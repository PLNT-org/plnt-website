import { randomUUID } from 'crypto'
import { gunzipSync } from 'zlib'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { BUCKETS, getSignedUrl } from '@/lib/supabase/storage'
import { verifyAccessToken, verifyEditToken } from '@/lib/share/access-token'
import { isListedStaff, verifiedStaffEmail } from '@/lib/share/staff-code'
import { isAllowedEmail } from '@/lib/auth/allowlist'
import {
  MAX_REVIEW_COUNTS,
  MAX_REVIEW_POINTS,
  reviewFlightKey,
  type ReviewCount,
  type ReviewCountMeta,
} from '@/lib/share/review-count'

// Review counts on a gated share (see src/lib/share/review-count.ts). Every method needs the access and
// edit tokens plus this browser's staff cookie, and checks the share's list again, so taking someone off
// a share stops their uploads at once.

export const dynamic = 'force-dynamic'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)
const bucket = () => supabaseAdmin.storage.from(BUCKETS.PROPERTY_SHARES)

const SIGNED_URL_TTL = 21600
const MAX_BODY = 4_400_000 // gzipped; Vercel refuses bodies over 4.5 MB
const MAX_UNZIPPED = 30_000_000
const ID = /^[0-9a-f-]{36}$/

const fail = (error: string, status: number) => NextResponse.json({ error }, { status })
const folder = (shareId: string, flightKey: string) => `${shareId}/review/${flightKey}`

interface Bounds { north: number; south: number; east: number; west: number }

async function staffContext(request: NextRequest, linkToken: string) {
  const q = request.nextUrl.searchParams
  const shareId = verifyAccessToken(q.get('k') ?? '')?.shareId
  if (!shareId) return { error: fail('Unauthorized', 401) }
  const email = verifiedStaffEmail(request)
  if (!email || !verifyEditToken(q.get('e') ?? '', shareId)) return { error: fail('PLNT staff only.', 403) }
  const { data: share } = await supabaseAdmin
    .from('property_shares')
    .select('id, token, allowed_emails, bounds, flights')
    .eq('id', shareId)
    .single()
  if (!share || share.token !== linkToken || !isListedStaff(email, share.allowed_emails || [])) {
    return { error: fail('PLNT staff only.', 403) }
  }
  const flightKey = q.get('flight') ?? ''
  const flight = (Array.isArray(share.flights) ? share.flights : []).find((f: any) => f.key === flightKey)
  if (!flight || !/^[\w.-]+$/.test(flightKey)) return { error: fail('That flight is not on this link.', 404) }
  return { shareId, email, flightKey, bounds: (flight.bounds ?? share.bounds) as Bounds }
}

async function listMeta(shareId: string, flightKey: string): Promise<ReviewCountMeta[]> {
  const dir = folder(shareId, flightKey)
  const { data, error } = await bucket().list(dir, { limit: 1000 })
  if (error) throw new Error(error.message)
  const metas = await Promise.all(
    (data ?? [])
      .filter((f) => f.name.endsWith('.meta.json'))
      .map(async (f) => {
        const { data: blob } = await bucket().download(`${dir}/${f.name}`)
        return blob ? (JSON.parse(await blob.text()) as ReviewCountMeta) : null
      })
  )
  return metas.filter((m): m is ReviewCountMeta => !!m).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

const mayDelete = (email: string, meta: ReviewCountMeta) => meta.uploadedBy === email || isAllowedEmail(email)

async function toClient(shareId: string, email: string, meta: ReviewCountMeta): Promise<ReviewCount> {
  return {
    ...meta,
    pointsUrl: await getSignedUrl(
      BUCKETS.PROPERTY_SHARES,
      `${folder(shareId, meta.flightKey)}/${meta.id}.json`,
      SIGNED_URL_TTL
    ),
    canDelete: mayDelete(email, meta),
  }
}

// GET ?flight= — this flight's review counts, newest first.
export async function GET(request: NextRequest, { params }: { params: { token: string } }) {
  const ctx = await staffContext(request, params.token)
  if (ctx.error) return ctx.error
  try {
    const metas = await listMeta(ctx.shareId, ctx.flightKey)
    return NextResponse.json({ counts: await Promise.all(metas.map((m) => toClient(ctx.shareId, ctx.email, m))) })
  } catch (err) {
    console.error('[review-counts] list failed:', err)
    return fail('Could not load review counts.', 500)
  }
}

// POST ?flight=&name= — body: gzipped JSON [[lat, lng], ...].
export async function POST(request: NextRequest, { params }: { params: { token: string } }) {
  const ctx = await staffContext(request, params.token)
  if (ctx.error) return ctx.error
  const { shareId, email, flightKey, bounds } = ctx

  const name = (request.nextUrl.searchParams.get('name') ?? '').trim().slice(0, 80)
  if (!name) return fail('Give this count a name.', 400)

  const body = Buffer.from(await request.arrayBuffer())
  if (body.length > MAX_BODY) return fail('This count is too large to upload.', 413)
  let rows: unknown
  try {
    rows = JSON.parse(gunzipSync(body, { maxOutputLength: MAX_UNZIPPED }).toString())
  } catch {
    return fail('Could not read the uploaded count.', 400)
  }
  if (!Array.isArray(rows) || rows.length === 0) return fail('This file has no plants in it.', 400)
  if (rows.length > MAX_REVIEW_POINTS) return fail(`A count can have at most ${MAX_REVIEW_POINTS.toLocaleString()} plants.`, 413)

  // Keep only plain coordinate pairs, and refuse a count that belongs somewhere else.
  const pad = 0.0005 // about 50 m
  const points: [number, number][] = []
  for (const p of rows) {
    if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number') return fail('Could not read the uploaded count.', 400)
    const [lat, lng] = p
    if (lat > bounds.south - pad && lat < bounds.north + pad && lng > bounds.west - pad && lng < bounds.east + pad) points.push([lat, lng])
  }
  const outside = rows.length - points.length
  if (outside > rows.length * 0.05) {
    return fail(`${outside.toLocaleString()} of ${rows.length.toLocaleString()} plants fall outside this flight. Is it the right file?`, 400)
  }

  try {
    if ((await listMeta(shareId, flightKey)).length >= MAX_REVIEW_COUNTS) {
      return fail('This flight already has the most review counts it can hold. Delete one first.', 409)
    }
    const id = randomUUID()
    const dir = folder(shareId, flightKey)
    const meta: ReviewCountMeta = {
      id, flightKey, name, plantCount: points.length, uploadedBy: email, createdAt: new Date().toISOString(),
    }
    // The points go first: a count is listed only once its meta file exists.
    for (const [file, content] of [[`${id}.json`, points], [`${id}.meta.json`, meta]] as const) {
      const { error } = await bucket().upload(`${dir}/${file}`, JSON.stringify(content), { contentType: 'application/json' })
      if (error) throw new Error(error.message)
    }
    return NextResponse.json({ count: await toClient(shareId, email, meta), outside })
  } catch (err) {
    console.error('[review-counts] upload failed:', err)
    return fail('Could not save the count. Please try again.', 500)
  }
}

// DELETE ?flight=&id= — the uploader or an admin removes a review count and the dots edited on it.
export async function DELETE(request: NextRequest, { params }: { params: { token: string } }) {
  const ctx = await staffContext(request, params.token)
  if (ctx.error) return ctx.error
  const { shareId, email, flightKey } = ctx
  const id = request.nextUrl.searchParams.get('id') ?? ''
  if (!ID.test(id)) return fail('Unknown review count.', 404)
  try {
    const meta = (await listMeta(shareId, flightKey)).find((m) => m.id === id)
    if (!meta) return fail('Unknown review count.', 404)
    if (!mayDelete(email, meta)) return fail('Only the person who uploaded this count can delete it.', 403)
    const dir = folder(shareId, flightKey)
    const { error } = await bucket().remove([`${dir}/${id}.meta.json`, `${dir}/${id}.json`])
    if (error) throw new Error(error.message)
    const { error: editsError } = await supabaseAdmin
      .from('share_point_edits')
      .delete()
      .eq('share_id', shareId)
      .eq('flight_key', reviewFlightKey(flightKey, id))
    if (editsError) console.error('[review-counts] edits left behind:', editsError.message)
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[review-counts] delete failed:', err)
    return fail('Could not delete the count.', 500)
  }
}

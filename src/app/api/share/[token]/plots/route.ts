import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { verifyAccessToken } from '@/lib/share/access-token'

// Viewer-drawn boundary plots on a gated property share. Every request is gated
// by the same short-lived access token used for tiles (`?k=`), which a viewer
// only holds after clearing the share's email gate. The token encodes the
// share id, so we never trust a client-supplied share id.

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// Resolve the share id from the `?k=` access token, or null if missing/invalid.
function shareIdFromRequest(request: NextRequest): string | null {
  const k = request.nextUrl.searchParams.get('k')
  if (!k) return null
  return verifyAccessToken(k)?.shareId ?? null
}

interface GeoJSONPolygon {
  type: 'Polygon'
  coordinates: number[][][]
}

function isValidPolygon(b: any): b is GeoJSONPolygon {
  return (
    b &&
    b.type === 'Polygon' &&
    Array.isArray(b.coordinates) &&
    Array.isArray(b.coordinates[0]) &&
    b.coordinates[0].length >= 4 && // 3 points + closing point
    b.coordinates[0].every(
      (pt: any) => Array.isArray(pt) && pt.length === 2 && pt.every((n: any) => typeof n === 'number')
    )
  )
}

// Every handler returns whole rows, so a column added by a migration (planted_date)
// shows up once it exists and nothing breaks before then.
const PLOT_COLUMNS = '*'

// Map a DB row to the shape the client renders.
function toClientPlot(row: any) {
  return {
    id: row.id,
    boundary: row.boundary,
    areaAcres: row.area_acres,
    block: row.block,
    size: row.container_size,
    species: row.species,
    readinessDate: row.readiness_date,
    plantedDate: row.planted_date ?? null,
    manualCount: row.manual_count,
    // Published by PLNT's bay-layer sync; null on plots the viewer drew by hand.
    bayRef: row.bay_ref ?? null,
    bedRef: row.bed_ref ?? null,
    plantCount: row.plant_count ?? null,
    countMethod: row.count_method ?? null,
    countConfidence: row.count_confidence ?? null,
  }
}

// An operator-entered plant count: a non-negative integer, or null to go back to
// deriving the count from the imagery. Anything unparseable becomes null rather
// than 0 — "I didn't enter a number" must not read as "there are zero plants".
function parseManualCount(v: any): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number.parseInt(String(v), 10)
  return Number.isFinite(n) && n >= 0 ? n : null
}

// GET — list all plots for this share.
export async function GET(request: NextRequest) {
  const shareId = shareIdFromRequest(request)
  if (!shareId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Supabase caps a select at 1,000 rows; a property with its bays published
  // has a few thousand plots, so page through them.
  const PAGE = 1000
  const rows: any[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from('share_plots')
      .select(PLOT_COLUMNS)
      .eq('share_id', shareId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    rows.push(...(data || []))
    if (!data || data.length < PAGE) break
  }

  // Which flights each published bay was counted on (share_plot_counts has one
  // row per bay per flight). The map shows a bay only on those flights, so a
  // block flown on its own date does not litter the other flights' views. A bay
  // with no count rows stays on every flight.
  const flightKeys = new Map<string, string[]>()
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from('share_plot_counts')
      .select('plot_id, flight_key')
      .eq('share_id', shareId)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    for (const c of data || []) {
      if (!c.plot_id || !c.flight_key) continue
      const list = flightKeys.get(c.plot_id) ?? []
      if (!list.includes(c.flight_key)) list.push(c.flight_key)
      flightKeys.set(c.plot_id, list)
    }
    if (!data || data.length < PAGE) break
  }

  return NextResponse.json({ plots: rows.map((r) => ({ ...toClientPlot(r), flightKeys: flightKeys.get(r.id) ?? null })) })
}

// POST — create a plot. Body: { boundary, areaAcres?, block?, size?, species?, readinessDate?, manualCount?, email? }
export async function POST(request: NextRequest) {
  const shareId = shareIdFromRequest(request)
  if (!shareId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  if (!isValidPolygon(body?.boundary)) {
    return NextResponse.json({ error: 'A valid boundary polygon is required.' }, { status: 400 })
  }

  // Coerce numerics; allow null/empty. Keep block as an integer, size as numeric.
  const block =
    body.block === null || body.block === undefined || body.block === ''
      ? null
      : Number.parseInt(String(body.block), 10)
  const size =
    body.size === null || body.size === undefined || body.size === ''
      ? null
      : Number(body.size)
  const species = typeof body.species === 'string' && body.species.trim() ? body.species.trim() : null
  // Expect an ISO date string (yyyy-mm-dd) from the date input.
  const readinessDate =
    typeof body.readinessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.readinessDate)
      ? body.readinessDate
      : null
  const plantedDate =
    typeof body.plantedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.plantedDate) ? body.plantedDate : null
  const email =
    typeof body.email === 'string' && body.email.includes('@') ? body.email.trim().toLowerCase() : null
  // A viewer-drawn plot may name the bay or bed it sits in (e.g. "L-8"); kept in bed_ref,
  // which only published bays use otherwise (they also carry bay_ref, drawn plots never do).
  const bedRef = typeof body.bedRef === 'string' && body.bedRef.trim() ? body.bedRef.trim().slice(0, 40) : null

  const { data, error } = await supabaseAdmin
    .from('share_plots')
    .insert({
      share_id: shareId,
      boundary: body.boundary,
      area_acres: typeof body.areaAcres === 'number' ? body.areaAcres : null,
      block: Number.isFinite(block as number) ? block : null,
      container_size: Number.isFinite(size as number) ? size : null,
      species,
      readiness_date: readinessDate,
      manual_count: parseManualCount(body.manualCount),
      bed_ref: bedRef,
      // Only sent when set, so drawing a plot still works on a database without the column.
      ...(plantedDate ? { planted_date: plantedDate } : {}),
      created_by_email: email,
    })
    .select(PLOT_COLUMNS)
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ plot: toClientPlot(data) })
}

// PATCH — update a plot's tagged fields (block/size/species/readinessDate/
// manualCount) by id, without touching its boundary. Only the keys present in
// the body change.
export async function PATCH(request: NextRequest) {
  const shareId = shareIdFromRequest(request)
  if (!shareId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const id = body?.id
  if (!id) {
    return NextResponse.json({ error: 'A plot id is required.' }, { status: 400 })
  }

  // A published bay (bay_ref set) belongs to PLNT's bay-layer sync: a viewer may tag
  // its species and container size, nothing else. Its block, bay/bed name, dates and
  // count are dropped here whatever the body carries (counts go through /plot-counts).
  const { data: existing, error: findError } = await supabaseAdmin
    .from('share_plots')
    .select('id, bay_ref')
    .eq('id', id)
    .eq('share_id', shareId)
    .maybeSingle()
  if (findError) {
    return NextResponse.json({ error: findError.message }, { status: 500 })
  }
  if (!existing) {
    return NextResponse.json({ error: 'Plot not found.' }, { status: 404 })
  }
  if (existing.bay_ref) {
    body = { id, ...('size' in body ? { size: body.size } : {}), ...('species' in body ? { species: body.species } : {}) }
  }

  const update: Record<string, any> = { updated_at: new Date().toISOString() }
  if ('block' in body) {
    const n = body.block === null || body.block === '' ? null : Number.parseInt(String(body.block), 10)
    update.block = Number.isFinite(n as number) ? n : null
  }
  if ('size' in body) {
    const n = body.size === null || body.size === '' ? null : Number(body.size)
    update.container_size = Number.isFinite(n as number) ? n : null
  }
  if ('species' in body) {
    update.species = typeof body.species === 'string' && body.species.trim() ? body.species.trim().slice(0, 200) : null
  }
  if ('readinessDate' in body) {
    update.readiness_date =
      typeof body.readinessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.readinessDate)
        ? body.readinessDate
        : null
  }
  if ('plantedDate' in body) {
    update.planted_date =
      typeof body.plantedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.plantedDate) ? body.plantedDate : null
  }
  if ('bedRef' in body) {
    update.bed_ref = typeof body.bedRef === 'string' && body.bedRef.trim() ? body.bedRef.trim().slice(0, 40) : null
  }
  // Clearing the input sends '' -> null, which restores the derived count.
  if ('manualCount' in body) {
    update.manual_count = parseManualCount(body.manualCount)
  }

  const { data, error } = await supabaseAdmin
    .from('share_plots')
    .update(update)
    .eq('id', id)
    .eq('share_id', shareId) // never let one share edit another's plots
    .select(PLOT_COLUMNS)
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ plot: toClientPlot(data) })
}

// DELETE — remove a plot by id (scoped to this share). Body or query: { id }.
export async function DELETE(request: NextRequest) {
  const shareId = shareIdFromRequest(request)
  if (!shareId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const id = request.nextUrl.searchParams.get('id')
  if (!id) {
    return NextResponse.json({ error: 'A plot id is required.' }, { status: 400 })
  }

  const { error } = await supabaseAdmin
    .from('share_plots')
    .delete()
    .eq('id', id)
    .eq('share_id', shareId) // never let one share delete another's plots

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ ok: true })
}

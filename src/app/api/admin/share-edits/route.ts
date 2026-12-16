import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { authenticateRequest } from '@/lib/auth/api-auth'

// Admin-only read of the plant edit log: who added and deleted plants on gated
// links, as hourly totals. The table has RLS on with no policies, so the service
// role is the only way in, which is why this route re-checks admin.

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

export async function GET(request: NextRequest) {
  const { isAdmin, errorResponse } = await authenticateRequest(request, supabaseAdmin)
  if (errorResponse) return errorResponse
  if (!isAdmin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const days = Number(new URL(request.url).searchParams.get('days')) || 0 // 0 = all time
  const since = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : null

  // Page past PostgREST's 1000-row cap.
  const PAGE = 1000
  const rows: any[] = []
  for (let from = 0; ; from += PAGE) {
    let query = supabaseAdmin
      .from('share_edit_log_hourly')
      .select('*')
      .order('last_at', { ascending: false })
      .order('share_id')
      .order('flight_key')
      .order('email')
      .range(from, from + PAGE - 1)
    if (since) query = query.gte('last_at', since)
    const { data, error, status } = await query
    if (error) {
      const missing = status === 404
      return NextResponse.json(
        {
          error: missing
            ? 'The edit log table is not set up yet. Run supabase/migrations/20261215_add_share_edit_log.sql in the Supabase SQL editor.'
            : error.message,
        },
        { status: 500 }
      )
    }
    rows.push(...(data || []))
    if (!data || data.length < PAGE) break
  }

  const shareIds = Array.from(new Set(rows.map((r) => r.share_id)))
  const shares: Record<string, { label: string; flights: Record<string, string> }> = {}
  if (shareIds.length) {
    const { data } = await supabaseAdmin
      .from('property_shares')
      .select('id, title, client_name, flights')
      .in('id', shareIds)
    for (const s of data || []) {
      shares[s.id] = {
        // Many links are titled after the client; say the name once.
        label: Array.from(new Set([s.client_name, s.title].filter(Boolean))).join(' — '),
        flights: Object.fromEntries(
          (Array.isArray(s.flights) ? s.flights : []).map((f: any) => [f.key, f.label || f.date || f.key])
        ),
      }
    }
  }

  return NextResponse.json({
    rows: rows.map((r) => ({
      email: r.email,
      share_id: r.share_id,
      link: shares[r.share_id]?.label ?? 'Deleted link',
      flight_key: r.flight_key,
      map: shares[r.share_id]?.flights[r.flight_key] ?? r.flight_key,
      added: Number(r.added) || 0,
      deleted: Number(r.deleted) || 0,
      undone_adds: Number(r.undone_adds) || 0,
      undone_deletes: Number(r.undone_deletes) || 0,
      first_at: r.first_at,
      last_at: r.last_at,
    })),
  })
}

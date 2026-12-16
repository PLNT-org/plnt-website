import { createClient } from '@supabase/supabase-js'

// Append-only log of plants added and deleted on gated links. See
// supabase/migrations/20261215_add_share_edit_log.sql.
//
// Best-effort, like share_access_log: an edit that saved must not be reported as
// failed because the log line did not.

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

export type EditAction = 'add' | 'remove' | 'undo_add' | 'undo_remove'

interface LogArgs {
  shareId: string
  flightKey: string
  email: string | null
  via: 'click' | 'area' | 'reset'
  // Plants per action; zero or missing actions are skipped.
  plants: Partial<Record<EditAction, number>>
}

export async function logShareEdit({ shareId, flightKey, email, via, plants }: LogArgs): Promise<void> {
  const rows = Object.entries(plants)
    .filter(([, n]) => n && n > 0)
    .map(([action, n]) => ({ share_id: shareId, flight_key: flightKey, email, via, action, plants: n }))
  if (rows.length === 0) return
  try {
    const { error, status } = await supabaseAdmin.from('share_edit_log').insert(rows)
    if (error) console.error(`[share-edit-log] insert failed (${status}):`, error.message || JSON.stringify(error))
  } catch (err) {
    console.error('[share-edit-log] failed to record an edit:', err)
  }
}

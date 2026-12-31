import { createClient } from '@supabase/supabase-js'

// Species chosen on the species card. See supabase/migrations/20261231_add_share_species_picks.sql.

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

export interface SpeciesPick {
  species: string
  by: string
}

// The choice in force for every box on a share, as flight key -> box label -> pick.
// Null when they can't be read (e.g. before the migration has run), so the card offers no
// choice it could not save.
export async function readSpeciesPicks(shareId: string): Promise<Map<string, Map<string, SpeciesPick>> | null> {
  const out = new Map<string, Map<string, SpeciesPick>>()
  const PAGE = 1000
  for (let from = 0; ; from += PAGE) {
    const { data, error, status } = await supabaseAdmin
      .from('share_species_picks')
      .select('flight_key, box_label, species, picked_by')
      .eq('share_id', shareId)
      .order('id', { ascending: true }) // oldest first, so the newest choice wins
      .range(from, from + PAGE - 1)
    if (error) {
      console.error(`[species-picks] read failed (${status}):`, error.message)
      return null
    }
    for (const r of data || []) {
      const flight = out.get(r.flight_key) ?? new Map<string, SpeciesPick>()
      if (r.species) flight.set(r.box_label, { species: r.species, by: r.picked_by })
      else flight.delete(r.box_label)
      out.set(r.flight_key, flight)
    }
    if (!data || data.length < PAGE) return out
  }
}

export async function saveSpeciesPick(row: {
  share_id: string
  flight_key: string
  box_label: string
  species: string | null
  picked_by: string
}) {
  const { error } = await supabaseAdmin.from('share_species_picks').insert(row)
  return error
}

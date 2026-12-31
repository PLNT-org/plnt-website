import { NextRequest, NextResponse } from 'next/server'
import { verifySpeciesToken } from '@/lib/share/access-token'
import { saveSpeciesPick } from '@/lib/share/species-picks'

// Choose the species of one box on the species map. The token (`?p=`) is issued with the map to
// PLNT staff and the people listed for it; it carries the share, the flight and the person, so
// none of those are taken from the browser. Choices are read back through the access route.

// POST: { label, species }. An empty species takes the choice back.
export async function POST(request: NextRequest) {
  const who = verifySpeciesToken(request.nextUrl.searchParams.get('p') ?? '')
  if (!who) {
    return NextResponse.json({ error: 'Your session has ended. Reload the page and try again.' }, { status: 401 })
  }

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  const label = typeof body?.label === 'string' ? body.label.trim() : ''
  if (!label || label.length > 40) return NextResponse.json({ error: 'A box is required.' }, { status: 400 })
  if (body.species != null && typeof body.species !== 'string') {
    return NextResponse.json({ error: 'Species must be text.' }, { status: 400 })
  }
  const species = (body.species ?? '').trim().slice(0, 200) || null

  const error = await saveSpeciesPick({
    share_id: who.shareId,
    flight_key: who.flightKey,
    box_label: label,
    species,
    picked_by: who.email,
  })
  if (error) {
    console.error('[species-picks] save failed:', error.message)
    return NextResponse.json({ error: 'Could not save. Please try again.' }, { status: 500 })
  }
  return NextResponse.json({ pick: species ? { species, by: who.email } : null })
}

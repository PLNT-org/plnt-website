// publish-flight-species-boxes.mjs — put blocks of stock named by eye on a published flight.
// Uploads a GeoJSON file next to the flight's points.json and records it as species_boxes_path on the rgb
// layer. The access route sends it only to staff (@plnt.net addresses listed on the share by name).
// With --everyone a second file goes to everyone else on the share: the same boxes without those marked as
// having no plant (confidence None). Without --everyone, any such file is unlinked and the boxes are staff only.
// --pick a@b.com,c@d.com gives the staff map to those people too and lets them choose species on the card;
// --pick none takes it back. Without --pick the people already listed stay.
//
//   node --env-file=.env.local scripts/publish-flight-species-boxes.mjs <share_url_or_token> <flight_key> <boxes.geojson> [--everyone] [--pick <emails>] [--go]
//   node --env-file=.env.local scripts/publish-flight-species-boxes.mjs <share_url_or_token> <flight_key> --remove [--go]
//
// Without --go nothing is written. Each feature is a Polygon (lng/lat) with label, bay, common, botanical,
// confidence (High | Medium | Low | Unknown | None), could_also_be, what_shows, can, counted_plants, and
// optionally candidates (up to three names, likeliest first) for the card to offer. A top-level species_list holds
// the grower's own list, offered when none of those fit. Choices are kept by box label, so keep labels stable.

import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'

const BUCKET = 'property-shares'
const LEVELS = ['High', 'Medium', 'Low', 'Unknown', 'None']

async function main() {
  const go = process.argv.includes('--go')
  const everyone = process.argv.includes('--everyone')
  const args = process.argv.slice(2).filter((a) => a !== '--go' && a !== '--everyone')
  const at = args.indexOf('--pick')
  const pick = at < 0 ? null : args.splice(at, 2)[1]
  if (at >= 0 && !pick) throw new Error('--pick needs addresses, or none')
  const [shareRef, flightKey, file] = args
  if (!shareRef || !flightKey || !file) throw new Error('Usage: <share_url_or_token> <flight_key> <boxes.geojson | --remove> [--go]')
  const token = (shareRef.match(/\/share\/([^/?#\s]+)/)?.[1] ?? shareRef).trim()
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)

  const { data: share, error } = await supabase.from('property_shares').select('id, title, flights, allowed_emails').eq('token', token).single()
  if (error || !share) throw new Error('Share not found')
  const flight = (share.flights || []).find((f) => f.key === flightKey)
  if (!flight) throw new Error(`No flight "${flightKey}". Available: ${(share.flights || []).map((f) => f.key).join(', ')}`)
  const rgb = flight.layers.find((l) => l.type === 'rgb')
  if (!rgb) throw new Error('No rgb layer on this flight')

  if (file === '--remove') {
    delete rgb.species_boxes_path
    delete rgb.species_boxes_client_path
    delete rgb.species_emails
  } else {
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    if (!doc.features?.length) throw new Error('No features in the file')
    for (const f of doc.features) {
      const p = f.properties
      if (f.geometry?.type !== 'Polygon' || !LEVELS.includes(p.confidence) || !p.botanical || typeof p.counted_plants !== 'number')
        throw new Error(`Bad feature ${p?.label}`)
      const c = p.candidates
      if (c && (!Array.isArray(c) || c.length > 3 || c.some((n) => typeof n !== 'string' || !n.trim()))) throw new Error(`Bad candidates on ${p.label}`)
      for (const [lng, lat] of f.geometry.coordinates[0])
        if (lat > rgb.bounds.north || lat < rgb.bounds.south || lng > rgb.bounds.east || lng < rgb.bounds.west)
          throw new Error(`Box ${p.label} is outside this flight`)
    }
    const path = `${share.id}/${flightKey}/species_boxes.geojson`
    console.log(`${doc.features.length} boxes -> ${path}`)
    if (go) {
      const { error: e } = await supabase.storage.from(BUCKET).upload(path, JSON.stringify(doc), { contentType: 'application/json', upsert: true })
      if (e) throw e
    }
    rgb.species_boxes_path = path
    delete rgb.species_boxes_client_path
    if (everyone) {
      const shared = { ...doc, features: doc.features.filter((f) => f.properties.confidence !== 'None') }
      const clientPath = `${share.id}/${flightKey}/species_boxes_client.geojson`
      console.log(`${shared.features.length} boxes for everyone on the share -> ${clientPath}`)
      if (go) {
        const { error: e } = await supabase.storage.from(BUCKET).upload(clientPath, JSON.stringify(shared), { contentType: 'application/json', upsert: true })
        if (e) throw e
      }
      rgb.species_boxes_client_path = clientPath
    }
  }
  if (pick && file !== '--remove') {
    const people = pick === 'none' ? [] : pick.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
    const missing = people.filter((e) => !share.allowed_emails.includes(e))
    if (missing.length) throw new Error(`Not on this link: ${missing.join(', ')}`)
    if (people.length) rgb.species_emails = people
    else delete rgb.species_emails
  }
  console.log(`Besides PLNT staff, the map goes to: ${rgb.species_emails?.join(', ') || 'nobody'}`)
  const staff = (share.allowed_emails || []).filter((e) => /^[^@]+@plnt\.net$/.test(e)).length
  console.log(`"${share.title}" ${flightKey}: ${staff} staff viewers of ${share.allowed_emails.length} entries`)
  if (!go) return console.log('Dry run. Add --go to publish.')
  const { error: e } = await supabase.from('property_shares').update({ flights: share.flights }).eq('id', share.id)
  if (e) throw e
  console.log('Published')
}

main().catch((e) => {
  console.error(e.message || e)
  process.exit(1)
})

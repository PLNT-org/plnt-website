// publish-flight-layer.mjs — add one map layer (NDVI, NDRE, canopy height) or a report PDF to a
// flight that is already on a share, leaving its other layers, dots and tiles alone.
// (publish-survey.mjs clears every tile of the flight first, so it can't be used to add a layer.)
//
//   set -a; source .env.local; set +a
//   node scripts/publish-flight-layer.mjs layer  <share> <flight_key> <ndvi|ndre|chm> <tile_dir> <min> <max>
//   node scripts/publish-flight-layer.mjs tiles  <same arguments>      upload the tiles only, don't list the layer yet
//   node scripts/publish-flight-layer.mjs report <share> <flight_key> <file.pdf> "<button title>" [--staff | --everyone]
//
// --staff shows the report only to the @plnt.net viewers on the link, --everyone to all its viewers.
// With neither, a report being replaced keeps its viewers and a new one shows to everyone.
//
// tile_dir holds {z}/{x}/{y}.webp (gdal2tiles.py --xyz --tiledriver=WEBP), already coloured with
// the viewer's red-yellow-green ramp between min and max.

import { createClient } from '@supabase/supabase-js'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const BUCKET = 'property-shares'
const [mode, shareRef, flightKey, ...rest] = process.argv.slice(2)
if (!['layer', 'tiles', 'report'].includes(mode) || !shareRef || !flightKey) {
  console.error('usage: see the top of scripts/publish-flight-layer.mjs')
  process.exit(1)
}
const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
const token = (String(shareRef).match(/\/share\/([^/?#\s]+)/) || [null, String(shareRef)])[1].trim()

async function loadShare() {
  const { data, error } = await supabase.from('property_shares').select('id, title, flights, layers, allowed_emails').eq('token', token).single()
  if (error || !data) throw new Error(`Share not found for token ${token}`)
  const flight = (data.flights || []).find((f) => f.key === flightKey)
  if (!flight) throw new Error(`Flight "${flightKey}" is not on "${data.title}"`)
  return { share: data, flight }
}

// The top-level layers mirror the newest flight (older viewers read them).
async function save(share, flight) {
  const newest = [...share.flights].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0]
  const layers = newest?.key === flight.key ? flight.layers : share.layers
  const { error } = await supabase.from('property_shares').update({ flights: share.flights, layers, updated_at: new Date().toISOString() }).eq('id', share.id)
  if (error) throw new Error(error.message)
}

async function upload(path, body, contentType) {
  for (let n = 1; ; n++) {
    const { error } = await supabase.storage.from(BUCKET).upload(path, body, { contentType, upsert: true })
    if (!error) return
    if (n === 5) throw new Error(`${path}: ${error.message}`)
    await new Promise((r) => setTimeout(r, 500 * 2 ** n))
  }
}

const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.webp') ? [p] : [] })

const { share } = await loadShare()
if (mode === 'report') {
  const [file, title, who] = rest
  if (who && !['--staff', '--everyone'].includes(who)) throw new Error('viewers: --staff or --everyone')
  if (!file || !title) throw new Error('report needs <file.pdf> "<button title>"')
  const path = `${share.id}/${flightKey}/reports/${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}.pdf`
  const staff = (share.allowed_emails || []).filter((e) => /^[^@]+@plnt\.net$/i.test(e.trim()))
  if (who === '--staff' && !staff.length) throw new Error('no @plnt.net viewer is on this link')
  await upload(path, readFileSync(file), 'application/pdf')
  const now = await loadShare()
  const emails = who === '--staff' ? staff : who === '--everyone' ? undefined : now.flight.reports?.find((r) => r.path === path)?.emails
  now.flight.reports = [...(now.flight.reports || []).filter((r) => r.path !== path), { title, path, ...(emails ? { emails } : {}) }]
  await save(now.share, now.flight)
  console.log(`✅ "${title}" added to "${now.share.title}", flight ${flightKey} -> ${path}${emails ? ` (only ${emails.length} named viewers)` : ''}`)
} else {
  const [type, dir, min, max] = rest
  if (!['ndvi', 'ndre', 'chm'].includes(type) || !dir || !Number.isFinite(Number(min)) || !Number.isFinite(Number(max))) throw new Error('layer needs <ndvi|ndre|chm> <tile_dir> <min> <max>')
  const files = walk(dir)
  if (!files.length) throw new Error(`no .webp tiles in ${dir}`)
  for (let i = 0; i < files.length; i += 24) {
    await Promise.all(files.slice(i, i + 24).map((f) => upload(`${share.id}/${flightKey}/tiles/${type}/${relative(dir, f)}`, readFileSync(f), 'image/webp')))
  }
  console.log(`${files.length} ${type} tiles uploaded`)
  if (mode === 'layer') {
    const now = await loadShare()                                    // re-read: uploading takes minutes
    const zooms = readdirSync(dir).map(Number).filter(Number.isFinite)
    const rgb = now.flight.layers.find((l) => l.type === 'rgb')
    const layer = { type, tiled: true, bounds: rgb?.bounds || now.flight.bounds, max_zoom: Math.max(...zooms), value_min: Number(min), value_max: Number(max) }
    now.flight.layers = [...now.flight.layers.filter((l) => l.type !== type), layer]
    await save(now.share, now.flight)
    console.log(`✅ ${type} listed on "${now.share.title}", flight ${flightKey}`)
  }
}

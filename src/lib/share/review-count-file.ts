// Turns a plant-count file into the share's own points format: [[lat, lng], ...], 6 decimals.
//
// Accepts a GeoJSON FeatureCollection of points, in longitude/latitude or in a WGS84 UTM zone (what the
// counting scripts write, named in the file's `crs`), or a JSON array already in [[lat, lng], ...] form.

export type LatLng = [number, number]

// UTM easting/northing (WGS84) to degrees. Snyder's series, good to well under a millimetre in-zone.
export function utmToLatLng(easting: number, northing: number, zone: number, south: boolean): LatLng {
  const a = 6378137
  const f = 1 / 298.257223563
  const k0 = 0.9996
  const e2 = f * (2 - f)
  const ep2 = e2 / (1 - e2)
  const x = easting - 500000
  const y = south ? northing - 10000000 : northing
  const mu = y / k0 / (a * (1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256))
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2))
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 ** 2) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu)
  const sin1 = Math.sin(phi1)
  const cos1 = Math.cos(phi1)
  const tan1 = Math.tan(phi1)
  const c1 = ep2 * cos1 ** 2
  const t1 = tan1 ** 2
  const n1 = a / Math.sqrt(1 - e2 * sin1 ** 2)
  const r1 = (a * (1 - e2)) / (1 - e2 * sin1 ** 2) ** 1.5
  const d = x / (n1 * k0)
  const lat =
    phi1 -
    ((n1 * tan1) / r1) *
      (d ** 2 / 2 -
        ((5 + 3 * t1 + 10 * c1 - 4 * c1 ** 2 - 9 * ep2) * d ** 4) / 24 +
        ((61 + 90 * t1 + 298 * c1 + 45 * t1 ** 2 - 252 * ep2 - 3 * c1 ** 2) * d ** 6) / 720)
  const lng =
    (d -
      ((1 + 2 * t1 + c1) * d ** 3) / 6 +
      ((5 - 2 * c1 + 28 * t1 - 3 * c1 ** 2 + 8 * ep2 + 24 * t1 ** 2) * d ** 5) / 120) /
    cos1
  return [(lat * 180) / Math.PI, (lng * 180) / Math.PI + (zone * 6 - 183)]
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

// `merged` counts plants dropped because another one has the same rounded position.
export function parseCountFile(text: string): { points: LatLng[]; merged: number } {
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('This file is not valid JSON. Upload a .geojson or .json file.')
  }

  let points: LatLng[]
  if (Array.isArray(json)) {
    points = json.map((p) => {
      if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number') {
        throw new Error('Expected a list of [latitude, longitude] pairs.')
      }
      return [p[0], p[1]]
    })
  } else if (json?.type === 'FeatureCollection' && Array.isArray(json.features)) {
    const name = String(json.crs?.properties?.name ?? '')
    const epsg = Number(/EPSG:{1,2}(?:[\d.]*:)?(\d+)$/i.exec(name)?.[1] ?? 0)
    const utm = /^32[67](0[1-9]|[1-5]\d|60)$/.test(String(epsg))
    if (name && !utm && epsg !== 4326 && !/CRS84/i.test(name)) {
      throw new Error(`Unsupported coordinate system (${name}). Use longitude/latitude or WGS84 UTM.`)
    }
    const zone = epsg % 100
    const south = epsg >= 32700
    points = []
    for (const f of json.features) {
      const g = f?.geometry
      if (g?.type !== 'Point' || typeof g.coordinates?.[0] !== 'number' || typeof g.coordinates?.[1] !== 'number') {
        throw new Error('Every feature must be a single point (one per plant).')
      }
      const [x, y] = g.coordinates
      points.push(utm ? utmToLatLng(x, y, zone, south) : [y, x])
    }
  } else {
    throw new Error('Expected a GeoJSON FeatureCollection of points.')
  }

  // The map tells dots apart by their 6-decimal position (about 10 cm), so each position is kept once.
  const seen = new Set<string>()
  const out: LatLng[] = []
  for (const [la, ln] of points) {
    if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
      throw new Error('Some points are not longitude/latitude. If the file is in UTM, it must name its EPSG code in "crs".')
    }
    const lat = round6(la)
    const lng = round6(ln)
    const key = `${lat},${lng}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push([lat, lng])
  }
  if (out.length === 0) throw new Error('This file has no plants in it.')
  return { points: out, merged: points.length - out.length }
}

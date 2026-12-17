'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Layers, X, Maximize2, Minimize2, RotateCcw, Leaf, Pencil, Trash2, Check, ChevronUp, ChevronRight, ChevronLeft, Crosshair, Link2, Table2, Download, ChevronDown, FileSpreadsheet, FileText, MousePointerClick, Square, Lasso, Flag, LocateFixed, Navigation, Footprints, ClipboardList, Eye } from 'lucide-react'
import { ShareWalkthrough, TourChip, TourPointers, type Tour, type TourStep } from '@/components/share-walkthrough'
import { Slider } from '@/components/ui/slider'
import { SPECIES_LIST } from '@/lib/species-list'
import JSZip from 'jszip'

export type LayerType = 'rgb' | 'ndvi' | 'ndre' | 'chm'

interface GeoJSONPolygon {
  type: 'Polygon'
  coordinates: number[][][]
}

// A viewer-drawn boundary plot, tagged via the Block/Size/Species annotation layers.
// plot_sizes.json: one entry per plot id. Height is measured from the soil or the pot rim, or from
// the ground (pot included) where the crown hides the pot; width is the crown seen from above.
export interface PlotSize {
  height?: number | null
  width?: number | null
  height_from?: 'rim' | 'ground' | 'soil' | null
  plants?: number | null
  // Trunk caliper in inches (always inches, whatever the file's unit), e.g. a species average for a tree block.
  caliper_in?: number | null
  // Replaces the default "Estimated from the imagery…" line when PLNT says where the numbers came from.
  note?: string | null
}
export interface PlotSizeFile {
  unit: string // 'in', 'cm' or 'ft' (feet are shown to one decimal, for trees)
  plots: Record<string, PlotSize>
}

export interface SharePlot {
  id: string
  boundary: GeoJSONPolygon
  areaAcres?: number | null
  block?: number | null // block / bed / plot #
  size?: number | null // container size (gallons)
  species?: string | null
  readinessDate?: string | null // yyyy-mm-dd
  plantedDate?: string | null // yyyy-mm-dd
  // Operator-entered count. When set, it OVERRIDES the point-in-polygon count
  // for this plot everywhere the inventory totals it — for sections the imagery
  // can't count (uncovered strip, under shade cloth, staged after the flight).
  // null/undefined = derive the count from the detections, the default.
  manualCount?: number | null
  // Published by PLNT's bay-layer sync (scripts/sync-share-plots.mjs): the bay
  // id that survives redrawing, its bed, the latest published count and how it
  // was counted. null on plots the viewer drew by hand.
  bayRef?: string | null
  bedRef?: string | null
  plantCount?: number | null
  countMethod?: string | null
  countConfidence?: 'verified' | 'good' | 'medium' | 'estimate' | string | null
  // Flights this bay was counted on; it is drawn only while one of them is
  // showing. null = not tied to a flight (drawn on every flight).
  flightKeys?: string[] | null
}

// A flagged bay: task + note, created from the bay card or the phone.
export interface WorkOrder {
  id: string
  plotId: string | null
  bayRef: string | null
  task: string
  note: string | null
  plantCountAtCreation: number | null
  createdByEmail: string | null
  assignedTo: string | null
  dueDate: string | null
  status: 'open' | 'done' | 'cancelled' | string
  createdAt: string
}

const ORDER_TASKS: { value: string; label: string }[] = [
  { value: 'water', label: 'Water' },
  { value: 'prune', label: 'Prune' },
  { value: 'space', label: 'Space' },
  { value: 'relocate', label: 'Relocate' },
  { value: 'upsize', label: 'Upsize' },
  { value: 'pull', label: 'Pull' },
  { value: 'spray_ipm', label: 'Spray (IPM)' },
  { value: 'other', label: 'Other' },
]
const taskLabel = (v: string) => ORDER_TASKS.find((t) => t.value === v)?.label ?? v

// How the published count was made, in the client's words, with the colour the
// reviewer view paints the bay. Lightness differs as well as hue so the four
// read apart for everyone.
const CONFIDENCE_META: Record<string, { label: string; note: string; color: string }> = {
  verified: { label: 'Verified', note: 'Hand count or reviewer edit', color: '#1b5e20' },
  good: { label: 'Good', note: 'Detector saw every plant, within 3%', color: '#1e88e5' },
  medium: { label: 'Medium', note: 'Lattice under canopy, within 5%', color: '#ef6c00' },
  estimate: { label: 'Estimate', note: 'Assumed layout, within 15%', color: '#c62828' },
}
// Who sees how sure each count is: the confidence badge (Good / Medium / Estimate), how the
// count was made (e.g. "Lattice under canopy, within 5%") and the Reviewer view that colours
// bays by it. PLNT staff only; everyone else sees the counts alone.
const METHOD_NOTE_VIEWERS = ['porter@plnt.net']

const confidenceMeta = (c?: string | null) => CONFIDENCE_META[c ?? ''] ?? { label: 'Counted', note: 'Published by PLNT', color: '#4b5d52' }

// The three annotation layers the viewer can toggle on to draw + tag plots.
type AnnotKey = 'block' | 'size' | 'species'
const ANNOT_META: Record<AnnotKey, { label: string; hint: string }> = {
  block: { label: 'Block', hint: 'Block / bed / plot number' },
  size: { label: 'Size', hint: 'Container size (gallons)' },
  species: { label: 'Species', hint: 'Species name, ready date + count' },
}

// ---- Field mode -----------------------------------------------------------
// A handful of identified specimens someone will physically walk to (ground
// truth for a verification pass), as opposed to the thousands of anonymous
// detection dots. Published per-flight by scripts/publish-field-targets.mjs.
export interface FieldTarget {
  id: string // plant id, e.g. MR-B03-0905
  code: string // short field name, e.g. HIGH-01
  lat: number
  lng: number
  color?: string
  group?: string | null
  block?: number | null
  species?: string | null
  heightM?: number | null
  heightFt?: number | null
  confidence?: number | null
  status?: string | null
}

// What was actually found standing at the plant. `heightM` is canonical metres
// however it was typed; `pending` means it's on this device but not yet saved
// to the share.
export interface Measurement {
  heightM: number | null
  notes: string | null
  measuredAt?: string
  pending?: boolean
}

type HeightUnit = 'ft' | 'm'

const M_TO_FT = 3.28084
const toMeters = (v: number, unit: HeightUnit) => (unit === 'ft' ? v / M_TO_FT : v)
const fromMeters = (m: number, unit: HeightUnit) => (unit === 'ft' ? m * M_TO_FT : m)
// Heights are read to the nearest inch at best, so one decimal in feet and two
// in metres is the honest precision.
const fmtInUnit = (m: number, unit: HeightUnit) =>
  unit === 'ft' ? `${(m * M_TO_FT).toFixed(1)} ft` : `${m.toFixed(2)} m`
const fmtDelta = (m: number, unit: HeightUnit) => {
  const v = unit === 'ft' ? m * M_TO_FT : m
  const s = unit === 'ft' ? Math.abs(v).toFixed(1) : Math.abs(v).toFixed(2)
  return `${v >= 0 ? '+' : '−'}${s} ${unit}`
}

const DEFAULT_TARGET_COLOR = '#2E7D32'
// Below this the GPS fix is good enough to stand over the right plant; above it
// the dot is a neighbourhood, not a position, and we say so.
const GOOD_FIX_M = 8

function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const la1 = toRad(a.lat)
  const la2 = toRad(b.lat)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

// Initial great-circle bearing a→b, degrees clockwise from true north. The map
// is always north-up, so this doubles as the on-screen arrow rotation.
function bearingDegrees(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (d: number) => (d * Math.PI) / 180
  const la1 = toRad(a.lat)
  const la2 = toRad(b.lat)
  const dLng = toRad(b.lng - a.lng)
  const y = Math.sin(dLng) * Math.cos(la2)
  const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLng)
  return (Math.atan2(y, x) * 180) / Math.PI
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
const compassPoint = (deg: number) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8]

// Feet under a mile — the unit someone pacing a nursery block actually thinks in.
function fmtDistance(m: number): string {
  const ft = m * M_TO_FT
  if (ft < 1000) return `${Math.round(ft)} ft`
  return `${(ft / 5280).toFixed(2)} mi`
}

function fmtHeight(t: FieldTarget): string {
  if (t.heightM == null) return '—'
  const ft = t.heightFt ?? t.heightM * M_TO_FT
  return `${t.heightM.toFixed(2)} m · ${ft.toFixed(1)} ft`
}

export interface ShareLayer {
  type: LayerType
  url?: string // signed COG URL (used for client-side rendering when the user adjusts the legend range)
  tilesUrl?: string // pre-rendered XYZ tile template (fast default path)
  bounds: { north: number; south: number; east: number; west: number }
  value_min?: number
  value_max?: number
  plant_count?: number // in-boundary plant count (RGB layer only); shown when RGB is active
  pointsUrl?: string // signed URL to points.json ([[lat,lng],...]); per-plant dots, RGB only
  healthUrl?: string // signed URL to health.json ([[lat,lng,kind,reason],...]); flagged plants, RGB only
  speciesBoxesUrl?: string // signed URL to species_boxes.geojson; blocks named by eye from the photos
  speciesBoxesShared?: boolean // everyone on the share gets the boxes, not just PLNT staff
  plotSizeUrl?: string // signed URL to plot_sizes.json; average plant height / crown width per plot, RGB only
  inventoryBays?: boolean // this flight lists its published species bays in the inventory (RGB only)
  maxNativeZoom?: number // deepest zoom this layer has tiles for (default 22)
  fieldTargetsUrl?: string // signed URL to field-targets.json; only sent to viewers cleared for it
  fieldTargetsLabel?: string // panel/drawer title, e.g. "Height check (20)"
}

export interface ShareLocation {
  token: string
  title: string
  client_name?: string | null
  flights?: { key: string; date: string | null; label?: string | null }[] // this parcel's dropdown entries
}

export interface ShareFlight {
  key: string
  date: string | null // YYYY-MM-DD
  label?: string | null // shown in the dropdown instead of the date when set
  site_label?: string | null // multi-site share: shown under the title while this flight is open
  bounds: { north: number; south: number; east: number; west: number }
  layers: ShareLayer[]
  reports?: { title: string; url: string }[] // documents for this flight (signed URLs), opened from the header
}

export interface SharedPropertyData {
  title: string
  client_name?: string | null
  bounds: { north: number; south: number; east: number; west: number }
  layers: ShareLayer[]
  accessToken?: string // gates the plots API (draw/save boundary plots)
  // editToken (issued by the server to PLNT staff and the link's named editors) lets a viewer add and
  // remove plants and see edits marked as edits; everyone else sees the corrected count as plain dots.
  viewerIsStaff?: boolean
  editToken?: string
  locations?: ShareLocation[] // other locations this viewer's email can open
  flights?: ShareFlight[] // dated orthophoto sets for this parcel (newest first)
  // Confine the view to the surveyed parcel: the initial fitted view becomes
  // the zoom floor, and panning is clamped to the parcel's bounds. Zooming in
  // and panning within the parcel stay unrestricted. Set per share.
  lockToParcel?: boolean
  // Signed URL of this share's walkthrough steps (tour.json), when it has one.
  tourUrl?: string
  // Multi-site share: drop saved plots that lie outside this flight's bounds.
  plotsInBoundsOnly?: boolean
}

const MAX_NATIVE_ZOOM = 22 // matches the gdal2tiles pyramid; Leaflet upscales beyond

// A viewer's manual correction to the plant count on a gated share.
type PointEdit = { id: string; kind: 'add' | 'remove'; lat: number; lng: number }
// Round to 6 decimals to match points.json, so a 'remove' keys to the exact dot.
const ptKey = (lat: number, lng: number) => `${lat.toFixed(6)},${lng.toFixed(6)}`
// Health flags from the RGB screen: a stressed plant (browning, yellowing, discoloured, declined) or a sparse canopy.
type HealthFlag = { kind: string; reason: string }
const HEALTH_COLORS: Record<string, string> = { stressed: '#ef4444', sparse: '#f97316' }
// Blocks of stock named by eye from the photos.
type SpeciesBoxProps = {
  label: string
  bay: string
  common: string
  botanical: string
  confidence: 'High' | 'Medium' | 'Low' | 'Unknown' | 'None' // Unknown = not identified, None = empty pots
  could_also_be: string
  what_shows: string
  can: string
  counted_plants: number
  // Middle value in the box, inches, plant only. Left out where the photos don't give one.
  height_in?: number
  width_in?: number
  caliper_in?: number
  size_note?: string
  named_by?: string // who gave the name, when a person did; otherwise it was read from the photos
}
type SpeciesBoxFile = { features: { properties: SpeciesBoxProps; geometry: { coordinates: [number, number][][] } }[] }
const speciesNamed = (p: SpeciesBoxProps) => p.confidence === 'High' || p.confidence === 'Medium' || p.confidence === 'Low'
const speciesName = (p: SpeciesBoxProps) => p.common || p.botanical
// A few boxes lie outside the numbered bays; their `bay` says so in words.
const speciesBay = (p: SpeciesBoxProps) => (/\d/.test(p.bay) ? `Bay ${p.bay}` : p.bay.charAt(0).toUpperCase() + p.bay.slice(1))
// '#15' = 15 gallon. The growers' lists write box sizes as a bare 24, 36 or 48 (inches).
const containerName = (can: string) => {
  const n = can.replace('#', '')
  if (['24', '36', '48'].includes(n)) return `${n}-inch box`
  return /^\d+$/.test(n) ? `${n} gallon` : n === 'box' ? 'Wooden box' : n
}
const inchesText = (v?: number | null) => (v == null ? null : Math.round(v) >= 1 ? `${Math.round(v)} in` : 'under 1 in')
// Inventory lines from the species boxes: one per species and container, holding its boxes.
type SpeciesBoxLine = {
  key: string
  common: string
  botanical: string
  can: string
  count: number
  height: number | null
  width: number | null
  caliper: number | null
  boxes: SpeciesBoxProps[]
}
const speciesBoxLines = (file: SpeciesBoxFile | null): SpeciesBoxLine[] => {
  const groups = new Map<string, SpeciesBoxProps[]>()
  for (const { properties: p } of file?.features ?? []) {
    if (!p.counted_plants) continue // a box on ground that isn't part of the count
    const key = `sp:${p.botanical}|${p.botanical === 'No plant seen' ? '' : p.can}`
    groups.set(key, [...(groups.get(key) ?? []), p])
  }
  // Averages are weighted by each box's plants, over the boxes that have a reading. Unidentified
  // boxes are different plants, so an average across them would mean nothing.
  const avg = (boxes: SpeciesBoxProps[], field: 'height_in' | 'width_in' | 'caliper_in') => {
    if (boxes.length > 1 && !speciesNamed(boxes[0])) return null
    let sum = 0
    let n = 0
    for (const b of boxes) {
      const v = b[field]
      if (v == null) continue
      sum += v * b.counted_plants
      n += b.counted_plants
    }
    return n ? sum / n : null
  }
  // Named species first, then unidentified plants, then points with no plant.
  const rank = (p: SpeciesBoxProps) => (speciesNamed(p) ? 0 : p.confidence === 'Unknown' ? 1 : 2)
  const gallons = (can: string) => parseInt(can.replace('#', ''), 10) || Infinity
  return Array.from(groups, ([key, boxes]) => ({
    key,
    common: boxes[0].common,
    botanical: boxes[0].botanical,
    can: boxes[0].can,
    count: boxes.reduce((t, b) => t + b.counted_plants, 0),
    height: avg(boxes, 'height_in'),
    width: avg(boxes, 'width_in'),
    caliper: avg(boxes, 'caliper_in'),
    boxes: [...boxes].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })),
  })).sort(
    (a, b) =>
      rank(a.boxes[0]) - rank(b.boxes[0]) ||
      (a.common || a.botanical).localeCompare(b.common || b.botanical) ||
      a.botanical.localeCompare(b.botanical) ||
      gallons(a.can) - gallons(b.can)
  )
}
const speciesColor = (p: SpeciesBoxProps) => {
  if (!speciesNamed(p)) return '#d1d5db'
  let h = 0
  for (const c of p.common || p.botanical) h = (h * 31 + c.charCodeAt(0)) % 360
  return `hsl(${h}, 90%, 62%)`
}
const healthLabel = (h: HealthFlag) => `${h.kind === 'sparse' ? 'Sparse canopy' : 'Stressed'}: ${h.reason}`

// Multi-select erase: drag a box, or click out a free-form lasso. `null` is the
// original one-click-per-plant tool.
type EraseTool = 'rect' | 'lasso' | null
// A finished erase shape, awaiting confirmation. `detected` are model dots that
// get a 'remove' edit; `addIds` are viewer-added plants, undone by deleting them.
type AreaSelection = {
  ring: number[][] // [[lng, lat], ...] closed
  detected: { lat: number; lng: number }[]
  addIds: string[]
}
const ERASE_COLOR = '#ef4444'
const ERASE_TOOLS: { key: EraseTool; label: string; title: string; Icon: typeof Square }[] = [
  { key: null, label: 'Click', title: 'Add or remove one plant at a time', Icon: MousePointerClick },
  { key: 'rect', label: 'Box', title: 'Drag a rectangle to remove every plant inside', Icon: Square },
  { key: 'lasso', label: 'Lasso', title: 'Draw a polygon to remove every plant inside', Icon: Lasso },
]

// ColorBrewer RdYlGn (red = low/stressed, green = high/healthy) for NDVI and NDRE.
const RDYLGN: number[][] = [
  [165, 0, 38], [215, 48, 39], [244, 109, 67], [253, 174, 97], [254, 224, 139],
  [255, 255, 191], [217, 239, 139], [166, 217, 106], [102, 189, 99], [26, 152, 80], [0, 104, 55],
]
// Green -> tan -> brown for canopy height.
const TERRAIN: number[][] = [
  [26, 93, 26], [74, 127, 74], [143, 188, 143], [222, 184, 135], [139, 69, 19],
]

const LAYER_META: Record<LayerType, { label: string; ramp?: number[][]; unit?: string; defaultMin: number; defaultMax: number }> = {
  rgb: { label: 'RGB Orthophoto', defaultMin: 0, defaultMax: 0 },
  ndvi: { label: 'NDVI · Plant Health', ramp: RDYLGN, defaultMin: -0.1, defaultMax: 0.9 },
  ndre: { label: 'NDRE · Plant Health', ramp: RDYLGN, defaultMin: 0, defaultMax: 0.45 },
  chm: { label: 'Canopy Height', ramp: TERRAIN, unit: 'm', defaultMin: 0, defaultMax: 5 },
}

const Z_INDEX: Record<LayerType, number> = { rgb: 400, ndvi: 410, ndre: 415, chm: 420 }

function interpolateRamp(stops: number[][], t: number): [number, number, number] {
  const tt = Math.max(0, Math.min(1, t))
  const n = stops.length - 1
  const idx = tt * n
  const i = Math.floor(idx)
  const f = idx - i
  const a = stops[i]
  const b = stops[Math.min(i + 1, n)]
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ]
}

function rampToGradient(stops: number[][], direction = 'to right'): string {
  const parts = stops.map((c, i) => `rgb(${c[0]},${c[1]},${c[2]}) ${Math.round((i / (stops.length - 1)) * 100)}%`)
  return `linear-gradient(${direction}, ${parts.join(', ')})`
}

function swatchStyle(layerType: LayerType) {
  const meta = LAYER_META[layerType]
  if (meta.ramp) return { background: rampToGradient(meta.ramp, 'to right') }
  return { background: '#16a34a' }
}

function bakedRange(layer: ShareLayer): { min: number; max: number } {
  const meta = LAYER_META[layer.type]
  return {
    min: typeof layer.value_min === 'number' ? layer.value_min : meta.defaultMin,
    max: typeof layer.value_max === 'number' ? layer.value_max : meta.defaultMax,
  }
}

function fmtValue(layer: ShareLayer, v: number): string {
  const meta = LAYER_META[layer.type]
  const fixed = layer.type === 'ndvi' || layer.type === 'ndre' ? v.toFixed(2) : v.toFixed(1).replace(/\.0$/, '')
  return meta.unit ? `${fixed} ${meta.unit}` : fixed
}

// Stable color from a string — used to color plots by block when that layer is on.
const PLOT_PALETTE = [
  '#ef4444', '#f97316', '#f59e0b', '#84cc16', '#22c55e',
  '#14b8a6', '#06b6d4', '#0ea5e9', '#3b82f6', '#6366f1',
  '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f43f5e',
]
function stringToColor(str: string): string {
  let hash = 0
  for (let i = 0; i < str.length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash)
  return PLOT_PALETTE[Math.abs(hash) % PLOT_PALETTE.length]
}

// Polygon area in acres (Shoelace with spherical correction).
function plotAreaAcres(latlngs: L.LatLng[]): number {
  if (latlngs.length < 3) return 0
  const earthRadius = 6371000
  let area = 0
  for (let i = 0; i < latlngs.length; i++) {
    const j = (i + 1) % latlngs.length
    const lat1 = (latlngs[i].lat * Math.PI) / 180
    const lat2 = (latlngs[j].lat * Math.PI) / 180
    const lng1 = (latlngs[i].lng * Math.PI) / 180
    const lng2 = (latlngs[j].lng * Math.PI) / 180
    area += (lng2 - lng1) * (2 + Math.sin(lat1) + Math.sin(lat2))
  }
  area = Math.abs((area * earthRadius * earthRadius) / 2)
  return Math.round(area * 0.000247105 * 100) / 100
}

// Ray-casting point-in-polygon. `ring` is [[lng,lat], ...]; point is (lng, lat).
function pointInRing(lng: number, lat: number, ring: number[][]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0]
    const yi = ring[i][1]
    const xj = ring[j][0]
    const yj = ring[j][1]
    const intersect = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

// Average vertex of a ring [[lng,lat], ...] -> [lng, lat]. Used to find which
// block a species plot sits inside.
function ringCentroid(ring: number[][]): [number, number] {
  let sx = 0
  let sy = 0
  for (const [x, y] of ring) {
    sx += x
    sy += y
  }
  return [sx / ring.length, sy / ring.length]
}

const DEFAULT_PLOT_COLOR = '#10b981'

// A few muted colors cycled across plots so neighbours are easy to tell apart
// without being garish.
const PLOT_PALETTE4 = ['#3f7d5a', '#3f6f9e', '#b1894d', '#7d5e88']

// Escape text for safe insertion into the tooltip's innerHTML.
// Plant dot size for a zoom level: about a plant's width (~30 cm) on screen, up
// to 3 px, with the white outline only once dots are big enough to carry it.
// When a plant is under ~1 px wide the dots are hidden (`hidden`): Leaflet's
// canvas never draws a dot under a 1 px radius, so at several plants per pixel
// they painted the beds solid and hid the photo.
function dotStyle(zoom: number, lat: number): { radius: number; weight: number; fillOpacity: number; hidden: boolean } {
  const metresPerPx = (156543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom
  const px = 0.15 / metresPerPx
  const radius = Math.max(1, Math.min(3, px))
  return { radius, weight: radius >= 2.5 ? 1 : 0, fillOpacity: px >= 2 ? 1 : px >= 1 ? 0.6 : 0.35, hidden: px < 0.5 }
}

// How far from a dot a click in the add/remove click tool still removes that dot, in screen pixels:
// about 8 cm on the ground (so you needn't land on a 3 px dot), at least 3 px outside the dot, and at
// most 12 px so adds between closely spaced plants still work.
function deleteRadiusPx(zoom: number, lat: number): number {
  const metresPerPx = (156543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom
  return Math.max(dotStyle(zoom, lat).radius + 3, Math.min(12, 0.08 / metresPerPx))
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Color a plot by block when the Block layer is on; otherwise by size when
// viewing sizes alone; else cycle the muted 4-color palette by render index.
function plotColor(plot: SharePlot, annot: Record<AnnotKey, boolean>, idx: number): string {
  if (annot.block && plot.block != null) return stringToColor(`block-${plot.block}`)
  if (annot.size && plot.size != null) return stringToColor(`size-${plot.size}`)
  return PLOT_PALETTE4[idx % PLOT_PALETTE4.length]
}

function fmtReadiness(date: string): string {
  const d = new Date(`${date}T00:00:00`)
  if (Number.isNaN(d.getTime())) return date
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

// The label parts currently shown for a plot — one per annotation layer that is
// toggled on AND has a value. Block + size share a boundary (a block is one
// container size), so when both are on they read together, e.g.
// "Block 1 | 10-gallon". A plot's boundary is shown only when this is non-empty,
// so toggling a layer off hides the boundaries that depended on it.
function activePlotParts(plot: SharePlot, annot: Record<AnnotKey, boolean>): string[] {
  const parts: string[] = []
  // Block and size are captured together at draw time but display independently,
  // so you can view just sizes (block off) or just block numbers (size off).
  if (annot.block && plot.block != null) parts.push(`Block ${plot.block}`)
  if (annot.size && plot.size != null) parts.push(`${plot.size}-Gallon`)
  if (annot.species && plot.species) parts.push(plot.species)
  return parts
}

export default function SharedPropertyMap({
  data,
  token,
  viewerEmail,
  flightKey,
}: {
  data: SharedPropertyData
  token: string
  viewerEmail?: string
  flightKey?: string
}) {
  const mapContainerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)

  // Tile layers (the fast default path) and lazily-built COG layers (used when
  // the user drags the legend slider away from the baked range).
  const tileLayersRef = useRef<Partial<Record<LayerType, L.Layer>>>({})
  const cogLayersRef = useRef<Partial<Record<LayerType, L.Layer>>>({})
  const parsedRastersRef = useRef<Partial<Record<LayerType, any>>>({})
  const cogRangeRef = useRef<Partial<Record<LayerType, { min: number; max: number }>>>({})

  // Per-plant dots: one canvas renderer + a layer group built once from the
  // fetched [lat,lng] list (kept performant at ~10k+ points via canvas).
  const pointsLayerRef = useRef<L.LayerGroup | null>(null)
  const pointsCanvasRef = useRef<L.Canvas | null>(null)
  const pointsDataRef = useRef<[number, number][] | null>(null)
  // What the built dot layer currently shows, so an edit touches one marker instead of rebuilding all:
  // every detected dot's marker by ptKey, the viewer-added markers by edit id, and which detected
  // dots are hidden by a 'remove' edit.
  const baseMarkersRef = useRef<Map<string, L.CircleMarker>>(new Map())
  const addMarkersRef = useRef<Map<string, L.CircleMarker>>(new Map())
  const hiddenKeysRef = useRef<Set<string>>(new Set())
  const makeAddDotRef = useRef<((lat: number, lng: number) => L.CircleMarker) | null>(null)
  // Flagged plants keyed by ptKey, loaded once from health.json when the flight has one.
  const healthDataRef = useRef<Map<string, HealthFlag> | null>(null)

  const present = data.layers.map((l) => l.type)
  const [visible, setVisible] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(data.layers.map((l) => [l.type, l.type === 'rgb']))
  )
  // null = use baked tile colors. Non-null = recolor live via client-side COG.
  const [customRange, setCustomRange] = useState<Record<string, { min: number; max: number } | null>>(() =>
    Object.fromEntries(data.layers.map((l) => [l.type, null]))
  )
  const [ready, setReady] = useState<Record<string, boolean>>({})
  const [error, setError] = useState<Record<string, string>>({})
  const [cogLoading, setCogLoading] = useState<Record<string, boolean>>({})
  const [showPoints, setShowPoints] = useState(true)
  const [pointsLoading, setPointsLoading] = useState(false)
  const [showHealth, setShowHealth] = useState(true)
  const [healthCounts, setHealthCounts] = useState<{ stressed: number; sparse: number } | null>(null)
  // The raw flag rows, kept for per-bay counts on the bay card.
  const [healthRows, setHealthRows] = useState<[number, number, string, string][] | null>(null)
  // Species boxes, shown as soon as they load. While shown they take the clicks from the bays under them.
  const [speciesBoxes, setSpeciesBoxes] = useState<SpeciesBoxFile | null>(null)
  const [showSpeciesBoxes, setShowSpeciesBoxes] = useState(false)
  // The species box whose card is open, by its label, and the drawn boxes so it can be highlighted.
  const [selectedSpecies, setSelectedSpecies] = useState<string | null>(null)
  const speciesPolysRef = useRef<Map<string, { poly: L.Polygon; base: L.PathOptions }>>(new Map())
  // Average plant size per plot for this flight, measured from the imagery (PLNT publishes the file).
  const [plotSizes, setPlotSizes] = useState<PlotSizeFile | null>(null)
  // True while the map is zoomed out too far to draw single plants (see dotStyle).
  const [dotsHidden, setDotsHidden] = useState(false)

  // ---- Viewer count corrections (add missed / remove double-counted plants) ----
  const [pointEdits, setPointEdits] = useState<PointEdit[]>([])
  const [editingCount, setEditingCount] = useState(false)
  const [savingPoint, setSavingPoint] = useState(false)
  // Single-dot adds/removes are drawn at once and saved in the background; this counts saves in flight.
  const [pendingSaves, setPendingSaves] = useState(0)
  // A dot added a moment ago carries a temporary id until its save returns; this maps it to that save
  // (which resolves to the real id, or null if it failed) so an undo can wait for it.
  const tmpSavesRef = useRef(new Map<string, Promise<string | null>>())
  const tmpSeqRef = useRef(0)
  // Current edits for long-lived handlers (dot clicks, the layer builder) without re-binding them.
  const pointEditsRef = useRef<PointEdit[]>([])
  pointEditsRef.current = pointEdits
  // Refs so the long-lived map/marker click handlers always see current values
  // without being torn down and rebuilt on every edit.
  const editingCountRef = useRef(false)
  const skipNextMapClickRef = useRef(false)
  const addPointRef = useRef<(latlng: L.LatLng) => void>(() => {})
  const deletePointRef = useRef<(pt: { lat: number; lng: number; addId?: string }) => void>(() => {})

  // ---- Area erase (drag a rectangle / draw a lasso to remove many at once) ----
  // null = the one-at-a-time click tool, which stays the default.
  const [eraseTool, setEraseTool] = useState<EraseTool>(null)
  const eraseToolRef = useRef<EraseTool>(null)
  // The finished shape, held for confirmation before anything is deleted.
  const [areaSel, setAreaSel] = useState<AreaSelection | null>(null)
  const [erasing, setErasing] = useState(false)
  const [eraseError, setEraseError] = useState('')
  // Temporary geometry drawn while selecting (rubber-band box / lasso vertices).
  const eraseLayerRef = useRef<L.LayerGroup | null>(null)
  const eraseVertsRef = useRef<L.LatLng[]>([])
  // The confirmed-pending shape lives outside the scratch group so rebuilding
  // the draw handlers can't wipe it while the confirmation is open.
  const areaShapeRef = useRef<L.Polygon | null>(null)
  const finishLassoRef = useRef<() => void>(() => {})
  // Vertex count of the in-progress lasso — drives the Finish button (the only
  // way to close a shape on touch, where there's no double/right click).
  const [lassoVerts, setLassoVerts] = useState(0)
  const [panelOpen, setPanelOpen] = useState(() =>
    typeof window === 'undefined' ? true : window.matchMedia('(min-width: 640px)').matches
  )

  // ---- Annotation layers (Block / Size / Species) + viewer-drawn plots ----
  const [annot, setAnnot] = useState<Record<AnnotKey, boolean>>({ block: false, size: false, species: false })
  // Size is a sub-layer of block, so it can't enable drawing on its own.
  const anyAnnot = annot.block || annot.species
  const [plots, setPlots] = useState<SharePlot[]>([])
  const [isDrawing, setIsDrawing] = useState(false)
  // Which layer's Draw button started this drawing — decides the tag form's fields.
  const [drawMode, setDrawMode] = useState<'block' | 'species' | null>(null)
  // Draft holds the just-finished polygon awaiting the tag form.
  const [draft, setDraft] = useState<{ boundary: GeoJSONPolygon; areaAcres: number } | null>(null)
  // The saved plot currently being edited (fields only — boundary untouched).
  const [editing, setEditing] = useState<SharePlot | null>(null)
  const [form, setForm] = useState({ block: '', size: '', species: '', readinessDate: '', plantedDate: '', manualCount: '', bay: '' })
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')

  // ---- Published bays (PLNT's count per bay) and work orders ----
  // Bays are plots with a bayRef. They draw in their own layer whenever the
  // Block layer is on, with no label (there are thousands), and clicking one
  // opens the bay card instead of a popup.
  const [selectedBayId, setSelectedBayId] = useState<string | null>(null)
  // Reviewer view colours each bay by how it was counted; the client sees one colour.
  const [reviewer, setReviewer] = useState(false)
  const [orders, setOrders] = useState<WorkOrder[]>([])
  const [ordersOpen, setOrdersOpen] = useState(false)
  const [orderTask, setOrderTask] = useState('water')
  const [orderNote, setOrderNote] = useState('')
  const [orderBusy, setOrderBusy] = useState(false)
  const [orderMsg, setOrderMsg] = useState('')
  // Correcting a count: the number being typed, or null when not correcting.
  const [correctDraft, setCorrectDraft] = useState<string | null>(null)
  const [countBusy, setCountBusy] = useState(false)
  // Editing a published bay's species and container size on its card. Keyed by the
  // bay's id, so selecting another bay drops a half-typed edit.
  const [bayEdit, setBayEdit] = useState<{ id: string; species: string; size: string } | null>(null)
  const [bayEditBusy, setBayEditBusy] = useState(false)
  const [bayEditError, setBayEditError] = useState('')
  const baysLayerRef = useRef<L.LayerGroup | null>(null)

  const plotsLayerRef = useRef<L.LayerGroup | null>(null)
  // Overlay that lights up the plots of an expanded inventory line.
  const highlightLayerRef = useRef<L.LayerGroup | null>(null)
  const drawPointsRef = useRef<L.LatLng[]>([])
  const drawMarkersRef = useRef<L.CircleMarker[]>([])
  const drawPolygonRef = useRef<L.Polygon | null>(null)
  const rubberBandRef = useRef<L.Polyline | null>(null)
  const closingLineRef = useRef<L.Polyline | null>(null)

  // ---- Field mode (walk to named specimens and verify them) ----
  const fieldLayer = data.layers.find((l) => l.type === 'rgb' && l.fieldTargetsUrl)
  const [targets, setTargets] = useState<FieldTarget[]>([])
  const [showTargets, setShowTargets] = useState(true)
  const [fieldOpen, setFieldOpen] = useState(false)
  const [fieldFull, setFieldFull] = useState(false)
  const [activeTargetId, setActiveTargetId] = useState<string | null>(null)
  // What was actually measured, keyed by target id. Saved to the share and
  // mirrored to localStorage, so a dead cell signal mid-row loses nothing.
  const [measurements, setMeasurements] = useState<Record<string, Measurement>>({})
  const [unit, setUnit] = useState<HeightUnit>('ft')
  const [savingMeasurement, setSavingMeasurement] = useState(false)
  // Bad input for the target in hand — clears when you move to the next plant.
  const [measureError, setMeasureError] = useState('')
  // Why readings aren't reaching the share. Persists across targets, because
  // the cause (no signal, missing table) outlives any one entry.
  const [syncError, setSyncError] = useState('')
  // Draft entry for the active target — kept out of `measurements` so a
  // half-typed number never reads as a saved reading.
  const [draftHeight, setDraftHeight] = useState('')
  const [draftNotes, setDraftNotes] = useState('')
  // Live position from the browser's GPS: null until "Locate me" is pressed.
  const [gps, setGps] = useState<{ lat: number; lng: number; accuracy: number } | null>(null)
  const [gpsError, setGpsError] = useState('')
  const [tracking, setTracking] = useState(false)
  // Keep the map centred on you as you walk, until you pan it yourself.
  const [following, setFollowing] = useState(true)
  const followingRef = useRef(true)
  const watchIdRef = useRef<number | null>(null)
  const targetsLayerRef = useRef<L.LayerGroup | null>(null)
  const gpsLayerRef = useRef<L.LayerGroup | null>(null)
  // Target codes are only legible once the pins stop overlapping, so they fade
  // in past this zoom; below it the numbered pin carries the identity.
  const CODE_LABEL_ZOOM = 19
  // Measured heights are the thing worth reading, so their labels come in a
  // zoom level earlier than the plain target codes.
  const VALUE_LABEL_ZOOM = 18
  const [zoom, setZoom] = useState(18)

  const measureKey = `plnt-field-measurements:${token}:${flightKey ?? ''}`
  const unitKey = 'plnt-field-unit'

  // ---- Inventory drawer (bottom sheet over the map) ----
  const rootRef = useRef<HTMLDivElement>(null)
  const [invOpen, setInvOpen] = useState(false)
  const [invFrac, setInvFrac] = useState(0.5) // share of the map height the sheet takes
  const [invCounts, setInvCounts] = useState<Record<string, number> | null>(null)
  const [invCounting, setInvCounting] = useState(false)
  // Which species+size rollup rows are expanded to show their per-block breakdown.
  const [invExpanded, setInvExpanded] = useState<Set<string>>(new Set())
  const [dlMenuOpen, setDlMenuOpen] = useState(false)
  const dlMenuRef = useRef<HTMLDivElement>(null)
  // A click anywhere outside the download menu (or Escape) closes it.
  useEffect(() => {
    if (!dlMenuOpen) return
    const onDown = (e: PointerEvent) => {
      if (!dlMenuRef.current?.contains(e.target as Node)) setDlMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDlMenuOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [dlMenuOpen])
  // On a phone, opening the inventory closes an open bay panel, which would otherwise sit over the
  // drawer. On a wider screen the panel moves up above the drawer and stays open.
  useEffect(() => {
    if (invOpen && window.innerWidth < 640) {
      setSelectedBayId(null)
      setSelectedSpecies(null)
    }
    else setDlMenuOpen(false)
  }, [invOpen])

  // ---- Guided walkthrough (tour.json on the share) ----
  // step: null = closed, -1 = intro card, 0.. = a step. Opens by itself the
  // first time this browser visits the share; after that it waits in the
  // Layers panel. The tour's own highlight sits in its own layer group so it
  // never fights the inventory highlight.
  const [tour, setTour] = useState<Tour | null>(null)
  const [tourStep, setTourStep] = useState<number | null>(null)
  // The link's own species list from tour.json (e.g. the grower's availability list). It applies
  // even when tour.json has no walkthrough steps; `only` drops the general list after it.
  const [linkSpecies, setLinkSpecies] = useState<{ list: string[]; only: boolean } | null>(null)
  const tourLayerRef = useRef<L.LayerGroup | null>(null)
  // Pills mode: a dashed "training line" the viewer traces, and its corners, which drawing clicks snap to.
  const tourGuideLayerRef = useRef<L.LayerGroup | null>(null)
  const tourGuideRef = useRef<L.LatLng[] | null>(null)
  const tourGuideKeyRef = useRef('')
  const tourSeenKey = `plnt-tour-seen:${token}`

  useEffect(() => {
    if (!data.tourUrl) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(data.tourUrl!)
        const t = (await res.json()) as Tour
        if (cancelled) return
        if (Array.isArray(t?.species_list) && t.species_list.length) {
          setLinkSpecies({ list: t.species_list, only: t.species_list_only === true })
        }
        if (!Array.isArray(t?.steps) || t.steps.length === 0) return
        // A tour written for one site of a multi-site share runs only on its flights.
        if (Array.isArray(t.flights) && t.flights.length && !t.flights.includes(flightKey ?? '')) return
        setTour(t)
        let seen = false
        try {
          seen = !!localStorage.getItem(tourSeenKey)
        } catch {
          /* private mode — just open it */
        }
        if (!seen) {
          if (t.mode === 'pills') {
            // Same clean start as the Walkthrough button (pills mode has no intro card).
            setPanelOpen(false)
            setTourStep(0)
          } else setTourStep(-1)
        }
      } catch (err) {
        console.error('Failed to load walkthrough:', err)
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.tourUrl])

  // A pointer step with `advance` moves on when the viewer clicks its control.
  useEffect(() => {
    if (!tour || tourStep == null || tourStep < 0) return
    const targets = (tour.steps[tourStep]?.point ?? []).filter((p) => p.advance).map((p) => p.target)
    if (!targets.length) return
    const onClick = (e: MouseEvent) => {
      // Any tagged element around the click counts (a row's cell and its button can both carry a tag).
      let el = (e.target as HTMLElement | null)?.closest?.('[data-tour]') as HTMLElement | null
      while (el && !targets.includes(el.dataset.tour ?? '')) el = el.parentElement?.closest('[data-tour]') as HTMLElement | null
      if (el) {
        setTimeout(() => {
          // The last step's control ends the tour.
          if (tourStep >= tour.steps.length - 1) closeTour()
          else setTourStep((s) => (s != null && s === tourStep ? s + 1 : s))
        }, 0)
      }
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tour, tourStep])

  // Pills mode: watch the page for a step that's already done (skip_if), whose result has
  // appeared (next_when), or whose controls are gone (return_to, e.g. a drawing cancelled).
  useEffect(() => {
    if (!tour || tour.mode !== 'pills' || tourStep == null || tourStep < 0) return
    const step = tour.steps[tourStep]
    if (!step) return
    const root = rootRef.current
    const has = (t?: string) => !!t && !!root?.querySelector(`[data-tour="${t}"]`)
    let missing = 0
    const id = window.setInterval(() => {
      if (has(step.next_when) || has(step.skip_if)) {
        if (tourStep >= tour.steps.length - 1) closeTour()
        else setTourStep((s) => (s === tourStep ? s + 1 : s))
        return
      }
      if (step.return_to != null && !(step.point ?? []).some((p) => has(p.target))) {
        missing += 1
        if (missing >= 3) setTourStep((s) => (s === tourStep ? step.return_to! : s))
      } else missing = 0
    }, 300)
    return () => window.clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tour, tourStep])

  // Pills mode: draw the step's guide (a dashed outline to trace) and frame it when it first appears.
  useEffect(() => {
    const map = mapRef.current
    const layer = tourGuideLayerRef.current
    if (!map || !layer) return
    layer.clearLayers()
    tourGuideRef.current = null
    const step = tour && tourStep != null && tourStep >= 0 ? tour.steps[tourStep] : null
    const ring = step?.guide?.coordinates?.[0]
    if (!ring) {
      tourGuideKeyRef.current = ''
      return
    }
    const coords = ring.map(([lng, lat]) => L.latLng(lat, lng))
    tourGuideRef.current = coords.slice(0, -1)
    L.polygon(coords, { pane: 'tour', color: '#ffffff', weight: 6, opacity: 0.85, fill: false, interactive: false }).addTo(layer)
    L.polygon(coords, { pane: 'tour', color: '#e5484d', weight: 3, dashArray: '8 7', fill: true, fillColor: '#e5484d', fillOpacity: 0.06, interactive: false }).addTo(layer)
    for (const c of tourGuideRef.current) {
      L.circleMarker(c, { pane: 'tour', radius: 6, color: '#e5484d', weight: 2, fillColor: '#ffffff', fillOpacity: 1, interactive: false }).addTo(layer)
    }
    const key = JSON.stringify(ring)
    if (key !== tourGuideKeyRef.current) {
      tourGuideKeyRef.current = key
      map.fitBounds(L.latLngBounds(coords).pad(0.15), { paddingTopLeft: [40, 60], paddingBottomRight: [320, 80] })
    }
  }, [tour, tourStep])

  // Species suggestions: the link's own list (e.g. its grower's catalog) first, then the general list.
  const speciesOptions = linkSpecies
    ? linkSpecies.only
      ? linkSpecies.list
      : [...linkSpecies.list, ...SPECIES_LIST.filter((x) => !linkSpecies.list.includes(x))]
    : SPECIES_LIST

  // Pills mode starts from a clean screen so the first steps (open Layers, turn on Species) show
  // every time: panel closed, Species off, inventory shut, no drawing in progress.
  const tourStepRef = useRef<number | null>(null)
  tourStepRef.current = tourStep
  const startTour = () => {
    if (tour?.mode === 'pills') {
      if (isDrawing) cancelDrawing()
      setPanelOpen(false)
      // With a species map the switch stays as it is: on, the tour skips its "turn on Species" step.
      if (!speciesBoxes) setAnnot((p) => ({ ...p, species: false }))
      setInvOpen(false)
      setSelectedBayId(null) // an open bay card would skip a "click this bay" step
      setTourStep(0)
    } else setTourStep(-1)
  }

  const closeTour = () => {
    setTourStep(null)
    try {
      localStorage.setItem(tourSeenKey, '1')
    } catch {
      /* ignore */
    }
  }

  const resetView = () => {
    const map = mapRef.current
    if (!map) return
    const { north, south, east, west } = data.bounds
    map.fitBounds([[south, west], [north, east]])
    zoomToDots(map)
  }

  // A share with plant dots opens zoomed in to where single dots show (see
  // dotStyle), centred on the property, rather than on the whole parcel where
  // the dots are hidden. "Zoom in to see each plant" and the zoom buttons
  // still reach the whole-property view.
  const zoomToDots = (map: L.Map) => {
    if (!data.layers.some((l) => l.type === 'rgb' && l.pointsUrl)) return
    const lat = map.getCenter().lat
    const z = Math.ceil(Math.log2((156543.03 * Math.cos((lat * Math.PI) / 180)) / 0.3))
    if (map.getZoom() < z) map.setView(map.getCenter(), z)
  }

  // Initialize map and create the tile layer for any layer that has one.
  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return

    const { north, south, east, west } = data.bounds
    const map = L.map(mapContainerRef.current, {
      center: [(north + south) / 2, (east + west) / 2],
      zoom: 18,
      maxZoom: 24,
      minZoom: 5,
    })

    L.tileLayer('https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}', {
      attribution: 'Imagery &copy; Google',
      maxZoom: 24,
    }).addTo(map)

    map.fitBounds([[south, west], [north, east]])
    zoomToDots(map)

    // On a parcel-locked share the landing view is the whole world the viewer
    // gets: its zoom becomes the floor, and panning is clamped to the parcel.
    // Zooming in and panning inside it stay unrestricted, and resetView's
    // fitBounds lands right back on this view. Viscosity 1 makes the pan edge
    // a hard stop rather than a rubber band.
    // Deferred until the container has real dimensions — fitting against a
    // zero-sized div yields a nonsense zoom, and we'd pin the floor to it.
    if (data.lockToParcel) {
      const parcel = L.latLngBounds([south, west], [north, east])
      const confineToParcel = () => {
        const size = map.getSize()
        if (size.x < 50 || size.y < 50) return false
        map.setMinZoom(map.getBoundsZoom(parcel))
        map.options.maxBoundsViscosity = 1
        map.setMaxBounds(parcel)
        return true
      }
      if (!confineToParcel()) map.once('resize', confineToParcel)
    }

    L.control.scale({ position: 'bottomleft' }).addTo(map)
    mapRef.current = map

    // The plant markers draw on a canvas in the overlay pane (z 400), which
    // swallows clicks on anything under it. Bays and viewer plots get their own
    // panes above it so they stay clickable; plots sit above bays.
    map.createPane('bays').style.zIndex = '410'
    map.createPane('plots').style.zIndex = '420'
    // Species boxes take the click from a species plot drawn over the same plants.
    map.createPane('species').style.zIndex = '425'
    // The walkthrough's block outline sits above both, and never takes clicks.
    const tourPane = map.createPane('tour')
    tourPane.style.zIndex = '430'
    tourPane.style.pointerEvents = 'none'
    // The plot being drawn sits above everything, including a walkthrough guide it traces.
    const drawPane = map.createPane('drawing')
    drawPane.style.zIndex = '440'
    drawPane.style.pointerEvents = 'none'

    // Published bays sit under the viewer-drawn plots so a hand-drawn plot
    // stays clickable on top of them.
    baysLayerRef.current = L.layerGroup().addTo(map)
    // Layer group that holds all saved viewer-drawn plots (redrawn by an effect).
    plotsLayerRef.current = L.layerGroup().addTo(map)
    // Highlight overlay sits on top of the plots (added last).
    highlightLayerRef.current = L.layerGroup().addTo(map)
    // The walkthrough's own outline, above everything else.
    tourLayerRef.current = L.layerGroup().addTo(map)
    tourGuideLayerRef.current = L.layerGroup().addTo(map)

    for (const layer of data.layers) {
      if (layer.tilesUrl) {
        const tileLayer = L.tileLayer(layer.tilesUrl, {
          opacity: 1,
          bounds: [
            [layer.bounds.south, layer.bounds.west],
            [layer.bounds.north, layer.bounds.east],
          ],
          maxNativeZoom: layer.maxNativeZoom ?? MAX_NATIVE_ZOOM,
          maxZoom: 24,
          zIndex: Z_INDEX[layer.type],
          crossOrigin: true,
        })
        tileLayersRef.current[layer.type] = tileLayer
        setReady((prev) => ({ ...prev, [layer.type]: true }))
      }
      // Non-tiled (legacy) layers get built as COGs by the sync effect below.
    }

    return () => {
      map.remove()
      mapRef.current = null
      tileLayersRef.current = {}
      cogLayersRef.current = {}
      parsedRastersRef.current = {}
      cogRangeRef.current = {}
      pointsLayerRef.current = null
      pointsCanvasRef.current = null
      targetsLayerRef.current = null
      gpsLayerRef.current = null
      plotsLayerRef.current = null
      baysLayerRef.current = null
      highlightLayerRef.current = null
      tourLayerRef.current = null
      eraseLayerRef.current = null
      areaShapeRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Sync the map to current state: which layers are visible, and whether each
  // is rendered as tiles (fast default) or as a recolored COG (when the user
  // has dragged the legend slider).
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    let cancelled = false

    const buildOrUpdateCog = async (layer: ShareLayer, range: { min: number; max: number }) => {
      if (!layer.url) return // no archived COG — can't recolor live
      const type = layer.type

      // Already built with the same range? Just ensure it's on the map.
      const existing = cogLayersRef.current[type]
      const lastRange = cogRangeRef.current[type]
      if (existing && lastRange && lastRange.min === range.min && lastRange.max === range.max) {
        if (!map.hasLayer(existing)) existing.addTo(map)
        return
      }

      setCogLoading((p) => ({ ...p, [type]: true }))
      try {
        if (!parsedRastersRef.current[type]) {
          const parseGeoRaster = (await import('georaster')).default
          parsedRastersRef.current[type] = await parseGeoRaster(layer.url)
        }
        if (cancelled) return

        const GeoRasterLayer = (await import('georaster-layer-for-leaflet')).default
        const gr: any = parsedRastersRef.current[type]
        const noData = gr.noDataValue
        const meta = LAYER_META[type]
        const options: any = {
          georaster: gr,
          opacity: 1,
          resolution: 128,
          zIndex: Z_INDEX[type],
        }
        if (meta.ramp) {
          const span = range.max - range.min || 1
          options.pixelValuesToColorFn = (values: number[]) => {
            const v = values[0]
            if (v === null || v === undefined || Number.isNaN(v) || v === noData) return undefined
            const [r, g, b] = interpolateRamp(meta.ramp!, (v - range.min) / span)
            return `rgb(${r},${g},${b})`
          }
        } else if (gr.numberOfRasters >= 4) {
          options.pixelValuesToColorFn = (values: number[]) => {
            const [r, g, b, a] = values
            if (a === 0) return undefined
            return `rgb(${r},${g},${b})`
          }
        }

        const old = cogLayersRef.current[type]
        if (old && map.hasLayer(old)) map.removeLayer(old)
        const newLayer = new GeoRasterLayer(options)
        if (cancelled) return
        newLayer.addTo(map)
        cogLayersRef.current[type] = newLayer
        cogRangeRef.current[type] = { ...range }
      } catch (err) {
        console.error(`Failed to build COG layer for ${type}:`, err)
        setError((p) => ({ ...p, [type]: err instanceof Error ? err.message : 'Failed to recolor layer' }))
      } finally {
        if (!cancelled) setCogLoading((p) => ({ ...p, [type]: false }))
      }
    }

    for (const layer of data.layers) {
      const type = layer.type
      const tile = tileLayersRef.current[type]
      const cog = cogLayersRef.current[type]
      const isOn = !!visible[type]
      const customized = customRange[type]
      // Use the COG (client-side recolor) when the user has tweaked the range,
      // or when there is no tile pyramid at all (legacy non-tiled share).
      const useCog = isOn && (!!customized || !tile)

      if (!isOn) {
        if (tile && map.hasLayer(tile)) map.removeLayer(tile)
        if (cog && map.hasLayer(cog)) map.removeLayer(cog)
        continue
      }

      if (useCog) {
        if (tile && map.hasLayer(tile)) map.removeLayer(tile)
        const range = customized ?? bakedRange(layer)
        void buildOrUpdateCog(layer, range)
      } else {
        if (cog && map.hasLayer(cog)) map.removeLayer(cog)
        if (tile && !map.hasLayer(tile)) tile.addTo(map)
      }
    }

    return () => {
      cancelled = true
    }
  }, [visible, customRange, ready, data.layers])

  // The plant count is tied to the RGB orthophoto, so it's only meaningful (and
  // only shown) while the RGB layer is the active one.
  const rgbLayer = data.layers.find((l) => l.type === 'rgb')
  const plotSizeUrl = rgbLayer?.plotSizeUrl
  useEffect(() => {
    setPlotSizes(null)
    if (!plotSizeUrl) return
    let cancelled = false
    fetch(plotSizeUrl)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: PlotSizeFile | null) => {
        if (!cancelled && j && j.plots) setPlotSizes(j)
      })
      .catch((err) => console.error('Failed to load plot sizes:', err))
    return () => {
      cancelled = true
    }
  }, [plotSizeUrl])
  const speciesBoxesUrl = rgbLayer?.speciesBoxesUrl
  useEffect(() => {
    setSpeciesBoxes(null)
    setSelectedSpecies(null)
    if (!speciesBoxesUrl) return
    let cancelled = false
    fetch(speciesBoxesUrl)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: SpeciesBoxFile | null) => {
        if (cancelled || !j || !Array.isArray(j.features)) return
        setSpeciesBoxes(j)
        // A flight with a species map opens with it on (the one switch covers drawn species plots too).
        setShowSpeciesBoxes(true)
        setAnnot((p) => ({ ...p, species: true }))
      })
      .catch((err) => console.error('Failed to load species boxes:', err))
    return () => {
      cancelled = true
    }
  }, [speciesBoxesUrl])
  // Displayed count = the baked detection count, plus viewer corrections. A
  // 'remove' only ever hides a real detected dot, so this stays accurate even
  // before points.json loads (no need to diff the full array).
  const baseCount = rgbLayer?.plant_count ?? pointsDataRef.current?.length ?? 0
  const addCount = pointEdits.reduce((n, e) => n + (e.kind === 'add' ? 1 : 0), 0)
  const removeCount = pointEdits.reduce((n, e) => n + (e.kind === 'remove' ? 1 : 0), 0)
  const effectiveCount = baseCount + addCount - removeCount
  const hasEdits = pointEdits.length > 0
  const isEditor = !!data.editToken
  const canEditCount = isEditor && !!rgbLayer?.pointsUrl && !!data.accessToken
  const showCount = !!visible['rgb'] && (typeof rgbLayer?.plant_count === 'number' || hasEdits)

  // With the plant markers off, the flagged plants can still be shown on their own.
  const showDots = showPoints || (showHealth && !!rgbLayer?.healthUrl)
  // Per-plant dots, tied to RGB visibility + the markers toggle. Fetch the
  // [lat,lng] list once, build the canvas marker group once, then just add/
  // remove it from the map as the toggles change.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const wantPoints = !!visible['rgb'] && showDots && !!rgbLayer?.pointsUrl
    let cancelled = false

    const ensure = async () => {
      const prev = pointsLayerRef.current
      if (!wantPoints) {
        if (prev && map.hasLayer(prev)) map.removeLayer(prev)
        return
      }
      setPointsLoading(true)
      try {
        if (!pointsDataRef.current) {
          const res = await fetch(rgbLayer!.pointsUrl!)
          pointsDataRef.current = await res.json()
        }
        if (rgbLayer!.healthUrl && !healthDataRef.current) {
          try {
            const res = await fetch(rgbLayer!.healthUrl)
            const rows: [number, number, string, string][] = await res.json()
            const m = new Map<string, HealthFlag>()
            for (const [lat, lng, kind, reason] of rows) m.set(ptKey(lat, lng), { kind, reason })
            healthDataRef.current = m
            setHealthRows(rows)
            setHealthCounts({
              stressed: rows.filter((r) => r[2] === 'stressed').length,
              sparse: rows.filter((r) => r[2] === 'sparse').length,
            })
          } catch (err) {
            console.error('Failed to load plant health flags:', err)
          }
        }
        if (cancelled) return
        if (!pointsCanvasRef.current) pointsCanvasRef.current = L.canvas({ padding: 0.5 })
        const renderer = pointsCanvasRef.current
        const group = L.layerGroup()
        const st0 = dotStyle(map.getZoom(), map.getCenter().lat)
        const dot0 = { radius: st0.radius, weight: st0.weight, fillOpacity: st0.fillOpacity }
        // In edit mode a dot is a click target (removes it); the handler reads
        // refs so we never rebuild the group just to toggle edit mode on/off.
        const onDotClick = (pt: { lat: number; lng: number; addId?: string }) => () => {
          // An area tool owns the clicks while it's picked — one-at-a-time
          // removal is the click tool's job.
          if (!editingCountRef.current || eraseToolRef.current) return
          // Leaflet fires this marker click before the map click; flag it so the
          // same click doesn't also drop a new point (see the map-click handler).
          skipNextMapClickRef.current = true
          deletePointRef.current(pt)
        }
        const makeDot = (lat: number, lng: number, added: boolean, style = dot0) => {
          const health = !added && showHealth ? healthDataRef.current?.get(ptKey(lat, lng)) : undefined
          const m = L.circleMarker([lat, lng], {
            renderer,
            ...style,
            // viewer-added = amber, flagged = red (stressed) / orange (sparse), detected = green
            fillColor: added && isEditor ? '#f59e0b' : health ? HEALTH_COLORS[health.kind] ?? '#ef4444' : '#22c55e',
            color: '#ffffff',
            opacity: 1,
          })
          if (health) m.bindTooltip(healthLabel(health), { direction: 'top', offset: [0, -6] })
          // A viewer-added dot is found again by position when clicked (its edit id changes once saved).
          m.on('click', onDotClick({ lat, lng, addId: added ? 'add' : undefined }))
          return m
        }
        // Merge the viewer's edits over the detected dots once, at build time; later edits are applied
        // one marker at a time by the effect below.
        const edits = pointEditsRef.current
        const hidden = new Set(edits.filter((e) => e.kind === 'remove').map((e) => ptKey(e.lat, e.lng)))
        const baseMarkers = new Map<string, L.CircleMarker>()
        for (const [lat, lng] of pointsDataRef.current!) {
          const key = ptKey(lat, lng)
          if (!showPoints && !healthDataRef.current?.has(key)) continue
          const m = makeDot(lat, lng, false)
          baseMarkers.set(key, m)
          if (!hidden.has(key)) m.addTo(group)
        }
        const addMarkers = new Map<string, L.CircleMarker>()
        for (const a of edits) {
          if (a.kind !== 'add' || !showPoints) continue
          const m = makeDot(a.lat, a.lng, true)
          addMarkers.set(a.id, m)
          m.addTo(group)
        }
        if (cancelled) return
        baseMarkersRef.current = baseMarkers
        addMarkersRef.current = addMarkers
        hiddenKeysRef.current = hidden
        // Edits apply to the full set of markers only; the flags-only view is rebuilt when it changes.
        makeAddDotRef.current = !showPoints ? null : (lat, lng) => {
          const st = dotStyle(map.getZoom(), map.getCenter().lat)
          return makeDot(lat, lng, true, { radius: st.radius, weight: st.weight, fillOpacity: st.fillOpacity })
        }
        if (prev && map.hasLayer(prev)) map.removeLayer(prev)
        pointsLayerRef.current = group
        // Zoomed out too far for single plants: keep the group off the map (the
        // zoom handler below adds it back once plants are about a pixel wide).
        if (!dotStyle(map.getZoom(), map.getCenter().lat).hidden) group.addTo(map)
        setDotsHidden(dotStyle(map.getZoom(), map.getCenter().lat).hidden)
      } catch (err) {
        console.error('Failed to load plant points:', err)
      } finally {
        if (!cancelled) setPointsLoading(false)
      }
    }

    void ensure()
    return () => {
      cancelled = true
    }
  }, [visible, showPoints, showDots, rgbLayer, showHealth])

  // Apply edits to the built dot layer one marker at a time: hide/show detected dots and add/remove
  // viewer-added ones, so a click redraws one dot rather than rebuilding tens of thousands.
  useEffect(() => {
    const group = pointsLayerRef.current
    const makeAdd = makeAddDotRef.current
    if (!group || !makeAdd) return
    const wantHidden = new Set<string>()
    const wantAdds = new Map<string, PointEdit>()
    for (const e of pointEdits) {
      if (e.kind === 'remove') wantHidden.add(ptKey(e.lat, e.lng))
      else wantAdds.set(e.id, e)
    }
    const hidden = hiddenKeysRef.current
    const base = baseMarkersRef.current
    const map = mapRef.current
    for (const key of Array.from(hidden)) {
      if (wantHidden.has(key)) continue
      const m = base.get(key)
      if (m) {
        // It missed any zoom restyle while hidden.
        if (map) {
          const st = dotStyle(map.getZoom(), map.getCenter().lat)
          m.setRadius(st.radius)
          m.setStyle({ weight: st.weight, fillOpacity: st.fillOpacity })
        }
        group.addLayer(m)
      }
      hidden.delete(key)
    }
    for (const key of Array.from(wantHidden)) {
      if (hidden.has(key)) continue
      const m = base.get(key)
      if (m) group.removeLayer(m)
      hidden.add(key)
    }
    const adds = addMarkersRef.current
    for (const [id, m] of Array.from(adds)) {
      if (wantAdds.has(id)) continue
      group.removeLayer(m)
      adds.delete(id)
    }
    for (const [id, e] of Array.from(wantAdds)) {
      if (adds.has(id)) continue
      const m = makeAdd(e.lat, e.lng)
      group.addLayer(m)
      adds.set(id, m)
    }
  }, [pointEdits])

  // Resize the plant dots as the map zooms (see dotStyle). Only acts when the
  // size actually changes, and restyles the whole canvas group in one pass.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    let last = ''
    const wantPoints = !!visible['rgb'] && showDots && !!rgbLayer?.pointsUrl
    const apply = () => {
      const group = pointsLayerRef.current
      if (!group || !wantPoints) {
        setDotsHidden(false)
        return
      }
      const st = dotStyle(map.getZoom(), map.getCenter().lat)
      setDotsHidden(st.hidden)
      if (st.hidden) {
        if (map.hasLayer(group)) map.removeLayer(group)
        return
      }
      if (!map.hasLayer(group)) group.addTo(map)
      const key = JSON.stringify(st)
      if (key === last) return
      last = key
      group.eachLayer((l) => {
        const m = l as L.CircleMarker
        m.setRadius(st.radius)
        m.setStyle({ weight: st.weight, fillOpacity: st.fillOpacity })
      })
    }
    apply()
    map.on('zoomend', apply)
    return () => {
      map.off('zoomend', apply)
    }
  }, [visible, showDots, rgbLayer])

  // ---- Field mode ----------------------------------------------------------

  // Mirror of the measurements, so a reload (or a dropped signal) never loses a
  // reading that hasn't reached the server yet.
  const cacheMeasurements = useCallback(
    (next: Record<string, Measurement>) => {
      try {
        window.localStorage.setItem(measureKey, JSON.stringify(next))
      } catch {
        /* private mode — the server copy is still the real one */
      }
    },
    [measureKey]
  )

  // Load: local cache first (instant, works offline), then the server's copy
  // merged over it. Anything still `pending` locally outranks the server — it's
  // a reading the server hasn't been told about yet.
  useEffect(() => {
    let cancelled = false
    let cached: Record<string, Measurement> = {}
    try {
      cached = JSON.parse(window.localStorage.getItem(measureKey) || '{}')
      setMeasurements(cached)
    } catch {
      /* bad JSON — start from the server */
    }
    try {
      const savedUnit = window.localStorage.getItem(unitKey)
      if (savedUnit === 'ft' || savedUnit === 'm') setUnit(savedUnit)
    } catch {
      /* keep the default */
    }
    const accessToken = data.accessToken
    if (!accessToken) return
    ;(async () => {
      try {
        const res = await fetch(
          `/api/share/${token}/measurements?k=${encodeURIComponent(accessToken)}&flight=${encodeURIComponent(
            flightKey ?? ''
          )}`
        )
        const body = await res.json()
        if (cancelled || !res.ok) return
        // No store on the server side (migration not run): its empty list says
        // nothing about what's on this device, so leave the cache alone.
        if (body.unavailable) return
        const merged: Record<string, Measurement> = {}
        for (const m of body.measurements || []) {
          merged[m.targetId] = { heightM: m.heightM, notes: m.notes, measuredAt: m.measuredAt }
        }
        for (const [id, m] of Object.entries(cached)) if (m.pending) merged[id] = m
        setMeasurements(merged)
        cacheMeasurements(merged)
      } catch {
        /* offline — the cache stands */
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measureKey, token, flightKey, data.accessToken])

  // Push one reading to the share. The local copy updates first and survives a
  // failed request — being out of signal at the far end of a block must not
  // cost you the number you just read off the pole.
  const saveMeasurement = useCallback(
    async (targetId: string, heightM: number | null, notes: string | null) => {
      setMeasureError('')
      setSavingMeasurement(true)
      setMeasurements((prev) => {
        const next = {
          ...prev,
          [targetId]: { heightM, notes, measuredAt: new Date().toISOString(), pending: true },
        }
        cacheMeasurements(next)
        return next
      })
      try {
        if (!data.accessToken) throw new Error('This link is read-only.')
        const res = await fetch(`/api/share/${token}/measurements?k=${encodeURIComponent(data.accessToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flightKey: flightKey ?? '', targetId, heightM, notes, email: viewerEmail }),
        })
        const body = await res.json()
        if (!res.ok) throw new Error(body.error || 'Could not save.')
        setMeasurements((prev) => {
          const next = { ...prev, [targetId]: { heightM, notes, measuredAt: body.measurement?.measuredAt } }
          cacheMeasurements(next)
          return next
        })
        setSyncError('')
      } catch (err) {
        // Keep the value, flag it, and let the retry sweep pick it up. Only a
        // server-supplied reason is worth showing; a bare network failure gets
        // the banner's default copy.
        setSyncError(err instanceof Error && err.message !== 'Failed to fetch' ? err.message : '')
      } finally {
        setSavingMeasurement(false)
      }
    },
    [cacheMeasurements, data.accessToken, flightKey, token, viewerEmail]
  )

  const clearMeasurement = useCallback(
    async (targetId: string) => {
      setMeasureError('')
      setMeasurements((prev) => {
        const next = { ...prev }
        delete next[targetId]
        cacheMeasurements(next)
        return next
      })
      if (!data.accessToken) return
      try {
        await fetch(
          `/api/share/${token}/measurements?k=${encodeURIComponent(data.accessToken)}&flight=${encodeURIComponent(
            flightKey ?? ''
          )}&target=${encodeURIComponent(targetId)}`,
          { method: 'DELETE' }
        )
      } catch {
        /* the local copy is gone; a stale server row loses to the next save */
      }
    },
    [cacheMeasurements, data.accessToken, flightKey, token]
  )

  // Flush anything that never reached the server, whenever the connection comes
  // back (and once on mount, covering a reload that happened while offline).
  const pendingKey = Object.entries(measurements)
    .filter(([, m]) => m.pending)
    .map(([id]) => id)
    .join(',')

  useEffect(() => {
    const accessToken = data.accessToken
    if (!pendingKey || !accessToken) return
    let cancelled = false
    const flush = async () => {
      for (const id of pendingKey.split(',')) {
        if (cancelled) return
        const m = measurements[id]
        if (!m?.pending) continue
        try {
          const res = await fetch(`/api/share/${token}/measurements?k=${encodeURIComponent(accessToken)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              flightKey: flightKey ?? '',
              targetId: id,
              heightM: m.heightM,
              notes: m.notes,
              email: viewerEmail,
            }),
          })
          if (!res.ok || cancelled) continue
          setMeasurements((prev) => {
            if (!prev[id]?.pending) return prev
            const next = { ...prev, [id]: { ...prev[id], pending: false } }
            cacheMeasurements(next)
            return next
          })
          setSyncError('')
        } catch {
          return // still offline; the next 'online' event tries again
        }
      }
    }
    void flush()
    window.addEventListener('online', flush)
    return () => {
      cancelled = true
      window.removeEventListener('online', flush)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingKey, data.accessToken, token, flightKey, viewerEmail])

  // Fetch the target list once (a few dozen points at most).
  useEffect(() => {
    const url = fieldLayer?.fieldTargetsUrl
    if (!url) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(url)
        const body = await res.json()
        const list: FieldTarget[] = Array.isArray(body) ? body : body?.targets || []
        if (!cancelled) setTargets(list.filter((t) => typeof t.lat === 'number' && typeof t.lng === 'number'))
      } catch (err) {
        console.error('Failed to load field targets:', err)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [fieldLayer?.fieldTargetsUrl])

  // Follow mode ends the moment you pan the map yourself — otherwise the next
  // fix yanks the view back and you can't look ahead down the row.
  useEffect(() => {
    followingRef.current = following
  }, [following])

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const stop = () => setFollowing(false)
    const onZoom = () => setZoom(map.getZoom())
    map.on('dragstart', stop)
    map.on('zoomend', onZoom)
    onZoom()
    return () => {
      map.off('dragstart', stop)
      map.off('zoomend', onZoom)
    }
  }, [ready])

  const stopTracking = useCallback(() => {
    if (watchIdRef.current != null) navigator.geolocation.clearWatch(watchIdRef.current)
    watchIdRef.current = null
    setTracking(false)
  }, [])

  const startTracking = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setGpsError('This browser has no GPS. Use the coordinates on the field sheet instead.')
      return
    }
    setGpsError('')
    setTracking(true)
    setFollowing(true)
    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        setGpsError('')
        setGps({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy })
      },
      (err) => {
        setGpsError(
          err.code === err.PERMISSION_DENIED
            ? 'Location is blocked. Allow it for plnt.net in your browser settings.'
            : 'No GPS fix yet — step into the open and give it a few seconds.'
        )
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }
    )
  }, [])

  // Stop the GPS watch when the map unmounts (switching flights remounts this).
  useEffect(() => stopTracking, [stopTracking])

  const activeTarget = targets.find((t) => t.id === activeTargetId) || null

  // Targets ordered for walking: nearest first once we have a fix, and anything
  // already measured sinks to the bottom. Without a fix, published order.
  const orderedTargets = (() => {
    const withDist = targets.map((t) => ({
      t,
      distance: gps ? distanceMeters(gps, t) : null,
      bearing: gps ? bearingDegrees(gps, t) : null,
      done: !!measurements[t.id],
    }))
    if (!gps) return withDist.sort((a, b) => Number(a.done) - Number(b.done))
    return withDist.sort(
      (a, b) => Number(a.done) - Number(b.done) || (a.distance as number) - (b.distance as number)
    )
  })()

  const activeDistance = gps && activeTarget ? distanceMeters(gps, activeTarget) : null
  const activeBearing = gps && activeTarget ? bearingDegrees(gps, activeTarget) : null
  const doneCount = targets.reduce((n, t) => n + (measurements[t.id] ? 1 : 0), 0)
  const activeMeasurement = activeTarget ? measurements[activeTarget.id] : undefined
  const unsyncedCount = Object.values(measurements).reduce((n, m) => n + (m.pending ? 1 : 0), 0)

  // Centre on a point in the map area still *visible* above the field drawer —
  // centring the container would park your GPS dot behind the sheet.
  const centerOn = (lat: number, lng: number, zoom?: number) => {
    const map = mapRef.current
    if (!map) return
    const z = zoom ?? map.getZoom()
    const h = rootRef.current?.clientHeight ?? 0
    const drawerPx = fieldOpen ? (fieldFull ? h : Math.round(h * 0.52)) : 0
    if (h - drawerPx < 80) return // map is effectively hidden; nothing to aim at
    // Middle of the strip that's actually on screen — below the heads-up card,
    // above the drawer.
    const topPx = activeTarget ? 250 : 60
    const desiredY = topPx + (h - drawerPx - topPx) / 2
    const pt = map.project([lat, lng], z).add([0, h / 2 - desiredY])
    map.setView(map.unproject(pt, z), z, { animate: true })
  }

  // Frame a target and make it the one being navigated to.
  const focusTarget = (t: FieldTarget) => {
    setActiveTargetId(t.id)
    setFollowing(false)
    centerOn(t.lat, t.lng, Math.max(mapRef.current?.getZoom() ?? 20, 21))
  }

  // Whichever target you're navigating to, load its saved reading into the
  // entry fields (or clear them for a fresh one).
  useEffect(() => {
    setMeasureError('')
    const m = activeTargetId ? measurements[activeTargetId] : undefined
    setDraftHeight(m?.heightM != null ? String(Number(fromMeters(m.heightM, unit).toFixed(unit === 'ft' ? 1 : 2))) : '')
    setDraftNotes(m?.notes ?? '')
    // Only when the selection changes — retyping mustn't be overwritten by a save.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTargetId])

  const advance = () => {
    if (!activeTarget) return
    const next = orderedTargets.find((o) => !o.done && o.t.id !== activeTarget.id)
    if (next) focusTarget(next.t)
    else setActiveTargetId(null)
  }

  // The field loop: type what you measured, save it against the plant, and get
  // pointed at the next-nearest one you haven't done.
  const saveAndAdvance = async () => {
    if (!activeTarget) return
    const raw = draftHeight.trim()
    const notes = draftNotes.trim() || null
    if (!raw && !notes) {
      setMeasureError('Enter the height you measured, or a note about why you couldn’t.')
      return
    }
    let heightM: number | null = null
    if (raw) {
      const n = Number(raw)
      if (!Number.isFinite(n) || n <= 0) {
        setMeasureError('That height doesn’t look like a number.')
        return
      }
      // Round here to the millimetre, matching what the API stores — otherwise
      // a foot reading lands locally as 1.097279964887041 and 1.097 on the
      // server, and the two copies never look equal.
      heightM = Math.round(toMeters(n, unit) * 1000) / 1000
      // A 60 m nursery plant is a unit slip (metres typed as feet, or vice versa).
      if (heightM > 60) {
        setMeasureError(`${n} ${unit} is out of range — check the unit toggle.`)
        return
      }
    }
    await saveMeasurement(activeTarget.id, heightM, notes)
    advance()
  }

  const changeUnit = (next: HeightUnit) => {
    if (next === unit) return
    // Convert whatever is half-typed so the number keeps meaning the same thing.
    const n = Number(draftHeight.trim())
    if (draftHeight.trim() && Number.isFinite(n)) {
      const inMeters = toMeters(n, unit)
      setDraftHeight(String(Number(fromMeters(inMeters, next).toFixed(next === 'ft' ? 1 : 2))))
    }
    setUnit(next)
    try {
      window.localStorage.setItem(unitKey, next)
    } catch {
      /* the toggle still works for this session */
    }
  }

  // Everything you came for, as one file: estimate, measurement, and the gap.
  const exportMeasurementsCSV = () => {
    const cell = (v: unknown) => {
      const s = v == null ? '' : String(v)
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const headers = [
      'stop', 'code', 'plant_id', 'block', 'group', 'latitude', 'longitude',
      'estimated_height_m', 'measured_height_m', 'delta_m', 'measured_height_ft',
      'notes', 'measured_at',
    ]
    const rows = targets.map((t, i) => {
      const m = measurements[t.id]
      const delta = m?.heightM != null && t.heightM != null ? m.heightM - t.heightM : null
      return [
        i + 1, t.code, t.id, t.block ?? '', t.group ?? '', t.lat, t.lng,
        t.heightM ?? '',
        m?.heightM ?? '',
        delta != null ? delta.toFixed(3) : '',
        m?.heightM != null ? (m.heightM * M_TO_FT).toFixed(2) : '',
        m?.notes ?? '',
        m?.measuredAt ?? '',
      ]
    })
    const csv = [headers, ...rows].map((r) => r.map(cell).join(',')).join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
    const a = document.createElement('a')
    a.href = url
    const slug = (data.title || 'field').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
    a.download = `${slug || 'field'}-${flightKey || 'flight'}-measurements.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // Numbered pins for the targets. Rebuilt whenever the set, the selection, or
  // the measured flags change — 20 markers, so cost is irrelevant.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    let group = targetsLayerRef.current
    if (!group) {
      group = L.layerGroup().addTo(map)
      targetsLayerRef.current = group
    }
    group.clearLayers()
    if (!showTargets || targets.length === 0) return

    targets.forEach((t, i) => {
      const m = measurements[t.id]
      const active = t.id === activeTargetId
      // A verified plant is the point of this layer, so it's the one that pops:
      // solid marker carrying its measured height. Anything still unmeasured
      // recedes to a hollow outline rather than the other way round.
      const verified = m?.heightM != null
      const color = verified ? '#15803d' : t.color || DEFAULT_TARGET_COLOR
      const size = active ? 34 : verified ? 30 : 24
      const showLabel = active || zoom >= (verified ? VALUE_LABEL_ZOOM : CODE_LABEL_ZOOM)
      const label = verified
        ? `<div class="plnt-target-value">${escapeHtml(fmtInUnit(m!.heightM!, unit))}</div>`
        : `<div class="plnt-target-code">${escapeHtml(t.code)}</div>`
      const icon = L.divIcon({
        className: 'plnt-target',
        html:
          `<div class="plnt-target-pin${active ? ' is-active' : ''}${verified ? ' is-verified' : ' is-todo'}" ` +
          `style="--c:${escapeHtml(color)};width:${size}px;height:${size}px;font-size:${active ? 13 : 11}px">` +
          `${String(i + 1)}</div>` +
          (showLabel ? label : ''),
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      })
      const marker = L.marker([t.lat, t.lng], { icon, zIndexOffset: active ? 1000 : 0 })
      marker.bindPopup(
        `<div style="min-width:170px;font-size:12px;line-height:1.55;">` +
          `<div style="font-weight:700;">${escapeHtml(t.code)}</div>` +
          `<div style="font-family:ui-monospace,Menlo,monospace;color:#6b7280;">${escapeHtml(t.id)}</div>` +
          (m?.heightM != null
            ? `<div style="margin-top:5px;color:#15803d;font-size:15px;font-weight:800;line-height:1.2;">` +
              `${escapeHtml(fmtInUnit(m.heightM, unit))}` +
              `<span style="font-size:11px;font-weight:600;"> measured</span></div>`
            : '') +
          `<div style="margin-top:4px;"><strong>Est. height:</strong> ${escapeHtml(fmtHeight(t))}` +
          (m?.heightM != null && t.heightM != null
            ? ` <span style="color:#6b7280;">(${escapeHtml(fmtDelta(m.heightM - t.heightM, unit))})</span>`
            : '') +
          `</div>` +
          (m?.notes ? `<div style="color:#b45309;">${escapeHtml(m.notes)}</div>` : '') +
          (t.block != null ? `<div><strong>Block:</strong> ${escapeHtml(String(t.block))}</div>` : '') +
          (t.species ? `<div><strong>Species:</strong> ${escapeHtml(t.species)}</div>` : '') +
          (t.group ? `<div style="color:#6b7280;">${escapeHtml(t.group)}</div>` : '') +
          `<div style="color:#9ca3af;font-size:11px;margin-top:3px;">${t.lat.toFixed(6)}, ${t.lng.toFixed(6)}</div>` +
          `</div>`
      )
      marker.on('click', () => setActiveTargetId(t.id))
      marker.addTo(group!)
    })
  }, [targets, showTargets, measurements, activeTargetId, zoom, unit])

  // Your position, its accuracy halo, and a guide line to the active target.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    let group = gpsLayerRef.current
    if (!group) {
      group = L.layerGroup().addTo(map)
      gpsLayerRef.current = group
    }
    group.clearLayers()
    if (!gps) return

    L.circle([gps.lat, gps.lng], {
      radius: Math.max(gps.accuracy, 1),
      color: '#2563eb',
      weight: 1,
      opacity: 0.5,
      fillColor: '#3b82f6',
      fillOpacity: 0.12,
      interactive: false,
    }).addTo(group)
    L.circleMarker([gps.lat, gps.lng], {
      radius: 7,
      color: '#ffffff',
      weight: 3,
      fillColor: '#2563eb',
      fillOpacity: 1,
      interactive: false,
    }).addTo(group)

    if (activeTarget) {
      // White casing under the dashed line so it reads over any imagery.
      const line: [number, number][] = [
        [gps.lat, gps.lng],
        [activeTarget.lat, activeTarget.lng],
      ]
      L.polyline(line, { color: '#ffffff', weight: 5, opacity: 0.85, interactive: false }).addTo(group)
      L.polyline(line, {
        color: '#2563eb',
        weight: 2.5,
        opacity: 1,
        dashArray: '7 6',
        interactive: false,
      }).addTo(group)
    }

    if (followingRef.current) centerOn(gps.lat, gps.lng)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gps, activeTarget, fieldOpen, fieldFull])

  // ---- Count-correction handlers ----
  // Single-dot edits are optimistic: the dot changes on screen at once (a temporary edit), the save
  // runs in the background, and a failed save puts the dot back with a short message.
  const kParam = data.accessToken ? encodeURIComponent(data.accessToken) : ''
  // Staff edit token, appended to every request that changes the count.
  const eQ = data.editToken ? `&e=${encodeURIComponent(data.editToken)}` : ''
  const saveFailed = useCallback(() => setEraseError('Could not save that change, so it was undone. Please try again.'), [])

  // Add a plant the model missed at the clicked location.
  const addPoint = useCallback(
    (latlng: L.LatLng) => {
      if (!data.accessToken) return
      // Keep the click where it was: 8 decimals is about 1 mm. (6 decimals moved a dot up to
      // ~5 cm, several screen pixels at the deepest zoom.)
      const lat = Math.round(latlng.lat * 1e8) / 1e8
      const lng = Math.round(latlng.lng * 1e8) / 1e8
      const tmpId = `tmp-${++tmpSeqRef.current}`
      setEraseError('')
      setPointEdits((p) => [...p, { id: tmpId, kind: 'add', lat, lng }])
      setPendingSaves((n) => n + 1)
      const save = (async (): Promise<string | null> => {
        try {
          const res = await fetch(`/api/share/${token}/points?k=${kParam}${eQ}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ flightKey: flightKey ?? '', kind: 'add', lat, lng, email: viewerEmail }),
          })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.edit) throw new Error('add failed')
          // Swap in the saved edit (a no-op if the viewer already undid this dot).
          setPointEdits((p) => p.map((e) => (e.id === tmpId ? body.edit : e)))
          return body.edit.id as string
        } catch {
          setPointEdits((p) => p.filter((e) => e.id !== tmpId))
          saveFailed()
          return null
        } finally {
          setPendingSaves((n) => n - 1)
          // Keep the entry briefly so an undo racing the save can still find it.
          setTimeout(() => tmpSavesRef.current.delete(tmpId), 60_000)
        }
      })()
      tmpSavesRef.current.set(tmpId, save)
    },
    [data.accessToken, kParam, token, flightKey, viewerEmail, saveFailed]
  )

  // The saved id for an edit id that may still be temporary (null if its save failed).
  const savedId = useCallback(async (id: string) => (id.startsWith('tmp-') ? (await tmpSavesRef.current.get(id)) ?? null : id), [])

  // Remove a dot: undo a viewer-added plant (delete its edit), or hide a detected dot
  // (record a 'remove' correction).
  const deletePoint = useCallback(
    (pt: { lat: number; lng: number; addId?: string }) => {
      if (!data.accessToken) return
      const key = ptKey(pt.lat, pt.lng)
      setEraseError('')
      if (pt.addId) {
        // Found by position: an added dot's id changes from temporary to saved under it.
        const adds = pointEditsRef.current.filter((e) => e.kind === 'add')
        const edit =
          adds.find((e) => e.lat === pt.lat && e.lng === pt.lng) ?? adds.find((e) => ptKey(e.lat, e.lng) === key)
        if (!edit) return
        setPointEdits((p) => p.filter((e) => e.id !== edit.id))
        setPendingSaves((n) => n + 1)
        void (async () => {
          try {
            const id = await savedId(edit.id)
            if (!id) return // its add never saved, so there is nothing to delete
            const res = await fetch(`/api/share/${token}/points?k=${kParam}&id=${encodeURIComponent(id)}${eQ}`, { method: 'DELETE' })
            if (!res.ok) throw new Error('undo failed')
          } catch {
            setPointEdits((p) => (p.some((e) => e.id === edit.id) ? p : [...p, edit]))
            saveFailed()
          } finally {
            setPendingSaves((n) => n - 1)
          }
        })()
        return
      }
      if (pointEditsRef.current.some((e) => e.kind === 'remove' && ptKey(e.lat, e.lng) === key)) return
      const tmpId = `tmp-${++tmpSeqRef.current}`
      setPointEdits((p) => [...p, { id: tmpId, kind: 'remove', lat: pt.lat, lng: pt.lng }])
      setPendingSaves((n) => n + 1)
      void (async () => {
        try {
          const res = await fetch(`/api/share/${token}/points?k=${kParam}${eQ}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ flightKey: flightKey ?? '', kind: 'remove', lat: pt.lat, lng: pt.lng, email: viewerEmail }),
          })
          const body = await res.json().catch(() => null)
          if (!res.ok || !body?.edit) throw new Error('remove failed')
          setPointEdits((p) => {
            // The server returns the existing edit if this dot was already removed elsewhere.
            const rest = p.filter((e) => e.id !== tmpId && e.id !== body.edit.id)
            return [...rest, body.edit]
          })
        } catch {
          setPointEdits((p) => p.filter((e) => e.id !== tmpId))
          saveFailed()
        } finally {
          setPendingSaves((n) => n - 1)
        }
      })()
    },
    [data.accessToken, kParam, token, flightKey, viewerEmail, savedId, saveFailed]
  )

  const resetPointEdits = useCallback(async () => {
    if (!data.accessToken || pointEdits.length === 0) return
    setSavingPoint(true)
    try {
      // Let single-dot saves land first, so none of them reappears after the reset.
      await Promise.all(Array.from(tmpSavesRef.current.values()))
      const res = await fetch(
        `/api/share/${token}/points?k=${encodeURIComponent(data.accessToken)}&flight=${encodeURIComponent(flightKey ?? '')}&all=1${eQ}`,
        { method: 'DELETE' }
      )
      if (res.ok) setPointEdits([])
    } catch {
      /* ignore */
    } finally {
      setSavingPoint(false)
    }
  }, [data.accessToken, token, flightKey, pointEdits.length])

  // ---- Area erase: select many plants at once, then remove them in one go ----

  // Wipe the temporary selection geometry (rubber-band box / lasso vertices).
  const clearEraseGeometry = useCallback(() => {
    eraseLayerRef.current?.clearLayers()
    eraseVertsRef.current = []
    setLassoVerts(0)
  }, [])

  // Turn a finished shape into a pending selection: which dots fall inside it.
  // Nothing is deleted until the viewer confirms.
  const selectArea = useCallback(
    async (ring: number[][]) => {
      setEraseError('')
      let base = pointsDataRef.current
      if (!base && rgbLayer?.pointsUrl) {
        try {
          const res = await fetch(rgbLayer.pointsUrl)
          base = await res.json()
          pointsDataRef.current = base
        } catch {
          /* fall through to the empty-selection message */
        }
      }
      const removedKeys = new Set(
        pointEdits.filter((e) => e.kind === 'remove').map((e) => ptKey(e.lat, e.lng))
      )
      const detected = (base ?? [])
        .filter(([lat, lng]) => !removedKeys.has(ptKey(lat, lng)) && pointInRing(lng, lat, ring))
        .map(([lat, lng]) => ({ lat, lng }))
      const addIds = pointEdits
        .filter((e) => e.kind === 'add' && pointInRing(e.lng, e.lat, ring))
        .map((e) => e.id)

      if (detected.length === 0 && addIds.length === 0) {
        clearEraseGeometry()
        setEraseError('No plants inside that area.')
        return
      }
      // Keep the shape on screen while the confirmation is open.
      clearEraseGeometry()
      const map = mapRef.current
      areaShapeRef.current?.remove()
      areaShapeRef.current = null
      if (map) {
        areaShapeRef.current = L.polygon(
          ring.map(([lng, lat]) => [lat, lng] as [number, number]),
          { color: ERASE_COLOR, weight: 2, fillColor: ERASE_COLOR, fillOpacity: 0.15 }
        ).addTo(map)
      }
      setAreaSel({ ring, detected, addIds })
    },
    [rgbLayer, pointEdits, clearEraseGeometry]
  )

  const cancelAreaSel = useCallback(() => {
    clearEraseGeometry()
    areaShapeRef.current?.remove()
    areaShapeRef.current = null
    setAreaSel(null)
    setEraseError('')
  }, [clearEraseGeometry])

  // Apply the pending selection: undo viewer-added plants by id, and record a
  // 'remove' for every detected dot inside the shape. Both are chunked so a
  // big area stays within one sane request each.
  const confirmAreaErase = useCallback(async () => {
    if (!areaSel || !data.accessToken) return
    const k = encodeURIComponent(data.accessToken)
    setErasing(true)
    setEraseError('')
    try {
      if (areaSel.addIds.length > 0) {
        // Dots added a moment ago may still carry a temporary id: wait for their saves.
        const ids = (await Promise.all(areaSel.addIds.map((id) => savedId(id)))).filter((id): id is string => !!id)
        const tmpGone = new Set(areaSel.addIds.filter((id) => id.startsWith('tmp-')))
        if (tmpGone.size) setPointEdits((p) => p.filter((e) => !tmpGone.has(e.id)))
        const CHUNK = 200
        const done: string[] = []
        for (let i = 0; i < ids.length; i += CHUNK) {
          const slice = ids.slice(i, i + CHUNK)
          const res = await fetch(
            `/api/share/${token}/points?k=${k}&ids=${encodeURIComponent(slice.join(','))}${eQ}`,
            { method: 'DELETE' }
          )
          if (!res.ok) throw new Error('delete failed')
          done.push(...slice)
        }
        const gone = new Set(done)
        setPointEdits((p) => p.filter((e) => !gone.has(e.id)))
      }

      if (areaSel.detected.length > 0) {
        const CHUNK = 2000
        for (let i = 0; i < areaSel.detected.length; i += CHUNK) {
          const res = await fetch(`/api/share/${token}/points?k=${k}${eQ}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              flightKey: flightKey ?? '',
              kind: 'remove',
              points: areaSel.detected.slice(i, i + CHUNK),
              email: viewerEmail,
            }),
          })
          const body = await res.json().catch(() => null)
          // Merge whatever landed, even on a partial failure, so the on-screen
          // count matches what's actually saved.
          if (body && Array.isArray(body.edits) && body.edits.length > 0) {
            setPointEdits((p) => {
              const have = new Set(p.map((e) => e.id))
              return [...p, ...body.edits.filter((e: PointEdit) => !have.has(e.id))]
            })
          }
          if (!res.ok) throw new Error('bulk remove failed')
        }
      }

      clearEraseGeometry()
      areaShapeRef.current?.remove()
      areaShapeRef.current = null
      setAreaSel(null)
    } catch {
      setEraseError('Could not remove all of those plants. Please try again.')
    } finally {
      setErasing(false)
    }
  }, [areaSel, data.accessToken, token, flightKey, viewerEmail, clearEraseGeometry, savedId])

  // Drag a box / click out a lasso while an area tool is picked. Skipped while a
  // selection is awaiting confirmation, so the shape on screen can't drift.
  useEffect(() => {
    const map = mapRef.current
    if (!map || !editingCount || !eraseTool || areaSel) return
    if (!eraseLayerRef.current) eraseLayerRef.current = L.layerGroup().addTo(map)
    const group = eraseLayerRef.current
    const el = map.getContainer()
    el.style.cursor = 'crosshair'

    const cleanups: (() => void)[] = []

    if (eraseTool === 'rect') {
      // Pointer events (not Leaflet's mouse events) so a finger drag works the
      // same as a mouse drag. Panning is off for the mode — a drag draws the box.
      map.dragging.disable()
      const prevTouchAction = el.style.touchAction
      el.style.touchAction = 'none'
      let origin: L.LatLng | null = null
      let last: L.LatLng | null = null
      let box: L.Rectangle | null = null

      const onDown = (ev: PointerEvent) => {
        if (ev.button !== 0) return // left / primary only
        origin = map.mouseEventToLatLng(ev)
        last = origin
        box?.remove()
        box = null
      }
      const onMove = (ev: PointerEvent) => {
        if (!origin) return
        ev.preventDefault()
        last = map.mouseEventToLatLng(ev)
        box?.remove()
        box = L.rectangle(L.latLngBounds(origin, last), {
          color: ERASE_COLOR,
          weight: 2,
          dashArray: '5, 5',
          fillColor: ERASE_COLOR,
          fillOpacity: 0.12,
        }).addTo(group)
      }
      // Bound to the window so releasing off the map still ends the drag.
      const onUp = () => {
        if (!origin || !last) return
        const b = L.latLngBounds(origin, last)
        origin = null
        box?.remove()
        box = null
        // A plain click (no drag) isn't a selection — ignore it.
        if (b.getNorthEast().distanceTo(b.getSouthWest()) < 2) return
        const n = b.getNorth()
        const s = b.getSouth()
        const w = b.getWest()
        const e = b.getEast()
        void selectArea([[w, s], [e, s], [e, n], [w, n], [w, s]])
      }
      el.addEventListener('pointerdown', onDown)
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
      cleanups.push(() => {
        el.removeEventListener('pointerdown', onDown)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        el.style.touchAction = prevTouchAction
        map.dragging.enable()
        box?.remove()
      })
    } else {
      // Lasso: click each corner, close it on the first vertex / double / right click.
      let rubber: L.Polyline | null = null
      let shape: L.Polygon | null = null

      const redraw = () => {
        shape?.remove()
        shape = null
        if (eraseVertsRef.current.length >= 2) {
          shape = L.polygon(eraseVertsRef.current, {
            color: ERASE_COLOR,
            weight: 2,
            dashArray: '5, 5',
            fillColor: ERASE_COLOR,
            fillOpacity: 0.12,
          }).addTo(group)
        }
      }
      const finish = () => {
        const pts = eraseVertsRef.current.slice()
        if (pts.length < 3) return
        rubber?.remove()
        rubber = null
        const ring = pts.map((p) => [p.lng, p.lat])
        ring.push(ring[0])
        void selectArea(ring)
      }
      finishLassoRef.current = finish

      const onClick = (e: L.LeafletMouseEvent) => {
        const pts = eraseVertsRef.current
        if (pts.length >= 3) {
          const first = map.latLngToContainerPoint(pts[0])
          if (first.distanceTo(map.latLngToContainerPoint(e.latlng)) <= 14) {
            finish()
            return
          }
        }
        const isFirst = pts.length === 0
        pts.push(e.latlng)
        L.circleMarker(e.latlng, {
          radius: isFirst ? 7 : 5,
          fillColor: isFirst ? '#ffffff' : ERASE_COLOR,
          color: isFirst ? ERASE_COLOR : '#fff',
          weight: isFirst ? 3 : 2,
          opacity: 1,
          fillOpacity: 1,
        }).addTo(group)
        setLassoVerts(pts.length)
        redraw()
      }
      const onMove = (e: L.LeafletMouseEvent) => {
        const pts = eraseVertsRef.current
        if (pts.length === 0) return
        rubber?.remove()
        rubber = L.polyline([pts[pts.length - 1], e.latlng], {
          color: ERASE_COLOR,
          weight: 2,
          dashArray: '5, 10',
          opacity: 0.7,
        }).addTo(group)
      }
      const onDbl = (e: L.LeafletMouseEvent) => {
        L.DomEvent.stopPropagation(e.originalEvent)
        finish()
      }
      const onCtx = (e: L.LeafletMouseEvent) => {
        L.DomEvent.preventDefault(e.originalEvent)
        finish()
      }
      map.on('click', onClick)
      map.on('mousemove', onMove)
      map.on('dblclick', onDbl)
      map.on('contextmenu', onCtx)
      map.doubleClickZoom.disable()
      cleanups.push(() => {
        map.off('click', onClick)
        map.off('mousemove', onMove)
        map.off('dblclick', onDbl)
        map.off('contextmenu', onCtx)
        map.doubleClickZoom.enable()
        finishLassoRef.current = () => {}
      })
    }

    // Esc backs out of a half-drawn shape.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') clearEraseGeometry()
    }
    document.addEventListener('keydown', onKey)

    return () => {
      cleanups.forEach((fn) => fn())
      document.removeEventListener('keydown', onKey)
      el.style.cursor = ''
      clearEraseGeometry()
    }
  }, [editingCount, eraseTool, areaSel, selectArea, clearEraseGeometry])

  // A pending selection belongs to one flight's dots — drop it if the flight changes.
  useEffect(() => {
    cancelAreaSel()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flightKey])

  // Esc also backs out of a selection waiting to be confirmed.
  useEffect(() => {
    if (!areaSel) return
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !erasing) cancelAreaSel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [areaSel, erasing, cancelAreaSel])

  // Keep the handler refs + mode flag current for the map/marker listeners.
  useEffect(() => {
    addPointRef.current = addPoint
  }, [addPoint])
  useEffect(() => {
    eraseToolRef.current = eraseTool
  }, [eraseTool])
  useEffect(() => {
    deletePointRef.current = deletePoint
  }, [deletePoint])
  useEffect(() => {
    editingCountRef.current = editingCount
  }, [editingCount])

  // Load this flight's saved corrections once we have an access token.
  useEffect(() => {
    if (!data.accessToken) {
      setPointEdits([])
      return
    }
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(
          `/api/share/${token}/points?k=${encodeURIComponent(data.accessToken!)}&flight=${encodeURIComponent(flightKey ?? '')}`
        )
        if (!res.ok) return
        const body = await res.json()
        if (!cancelled && Array.isArray(body.edits)) setPointEdits(body.edits)
      } catch {
        /* ignore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [data.accessToken, token, flightKey])

  // The visible dot (detected or viewer-added) nearest a click, if within the delete radius.
  const nearestDot = useCallback((map: L.Map, at: L.LatLng): { lat: number; lng: number; addId?: string } | null => {
    const group = pointsLayerRef.current
    if (!group || !map.hasLayer(group)) return null
    const R = deleteRadiusPx(map.getZoom(), at.lat)
    const p = map.latLngToContainerPoint(at)
    const a = map.containerPointToLatLng([p.x - R, p.y - R])
    const b = map.containerPointToLatLng([p.x + R, p.y + R])
    const latLo = Math.min(a.lat, b.lat), latHi = Math.max(a.lat, b.lat)
    const lngLo = Math.min(a.lng, b.lng), lngHi = Math.max(a.lng, b.lng)
    let best: { lat: number; lng: number; addId?: string } | null = null
    let bestD = R
    const consider = (ll: L.LatLng, added: boolean) => {
      if (ll.lat < latLo || ll.lat > latHi || ll.lng < lngLo || ll.lng > lngHi) return
      const d = map.latLngToContainerPoint(ll).distanceTo(p)
      if (d <= bestD) {
        bestD = d
        best = { lat: ll.lat, lng: ll.lng, addId: added ? 'add' : undefined }
      }
    }
    const hidden = hiddenKeysRef.current
    baseMarkersRef.current.forEach((m, key) => {
      if (!hidden.has(key)) consider(m.getLatLng(), false)
    })
    addMarkersRef.current.forEach((m) => consider(m.getLatLng(), true))
    return best
  }, [])

  // While editing with the click tool, a map click (not on a dot) adds a plant
  // there. The area tools take over the map's clicks when one is picked.
  useEffect(() => {
    const map = mapRef.current
    if (!map || !editingCount || eraseTool) return
    const onClick = (e: L.LeafletMouseEvent) => {
      if (skipNextMapClickRef.current) {
        skipNextMapClickRef.current = false
        return
      }
      // A click that just misses a dot removes that dot rather than adding a second plant beside it.
      const near = nearestDot(map, e.latlng)
      if (near) deletePointRef.current(near)
      else addPointRef.current(e.latlng)
    }
    map.on('click', onClick)
    const el = map.getContainer()
    el.style.cursor = 'crosshair'
    return () => {
      map.off('click', onClick)
      el.style.cursor = ''
    }
  }, [editingCount, eraseTool, nearestDot])

  // Load any previously-saved plots for this share once we have an access token.
  useEffect(() => {
    if (!data.accessToken) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(`/api/share/${token}/plots?k=${encodeURIComponent(data.accessToken!)}`)
        if (!res.ok) return
        const body = await res.json()
        if (!cancelled && Array.isArray(body.plots)) {
          let list: SharePlot[] = body.plots
          if (data.plotsInBoundsOnly) {
            const b = data.bounds
            const inside = (p: SharePlot) => {
              const ring = p.boundary?.coordinates?.[0]
              const c = Array.isArray(ring) ? ring[0] : null
              if (!Array.isArray(c)) return true
              const [lng, lat] = c
              return lat >= b.south - 0.002 && lat <= b.north + 0.002 && lng >= b.west - 0.002 && lng <= b.east + 0.002
            }
            list = list.filter(inside)
          }
          setPlots(list)
          // A share with published bays opens with them showing.
          if (list.some((p: SharePlot) => p.bayRef)) setAnnot((prev) => ({ ...prev, block: true }))
        }
      } catch {
        // Non-fatal — the map still works without saved plots.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [token, data.accessToken])

  // Work orders for this share, newest first.
  useEffect(() => {
    if (!data.accessToken) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(`/api/share/${token}/work-orders?k=${encodeURIComponent(data.accessToken!)}`)
        if (!res.ok) return
        const body = await res.json()
        if (!cancelled && Array.isArray(body.orders)) setOrders(body.orders)
      } catch {
        // Non-fatal — the map works without orders.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [token, data.accessToken])

  const selectedBay = selectedBayId ? plots.find((p) => p.id === selectedBayId) ?? null : null
  // A drawn plot has no published count: it counts the plant dots inside its outline
  // (with the viewer's dot edits applied), like the inventory does.
  const dotsInPlot = (p: SharePlot): number | null => {
    const ring = p.boundary?.coordinates?.[0]
    const base = pointsDataRef.current
    if (!ring || !base) return null
    let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity
    for (const [lng, lat] of ring) {
      if (lng < minLng) minLng = lng
      if (lng > maxLng) maxLng = lng
      if (lat < minLat) minLat = lat
      if (lat > maxLat) maxLat = lat
    }
    const removed = new Set(pointEdits.filter((e) => e.kind === 'remove').map((e) => ptKey(e.lat, e.lng)))
    const inside = (lat: number, lng: number) =>
      lat >= minLat && lat <= maxLat && lng >= minLng && lng <= maxLng && pointInRing(lng, lat, ring)
    let n = 0
    for (const [lat, lng] of base) if (!removed.has(ptKey(lat, lng)) && inside(lat, lng)) n++
    for (const a of pointEdits) if (a.kind === 'add' && inside(a.lat, a.lng)) n++
    return n
  }
  const showMethodNotes = !!viewerEmail && METHOD_NOTE_VIEWERS.includes(viewerEmail.trim().toLowerCase())
  const bayCount = (p: SharePlot) => p.manualCount ?? p.plantCount ?? (p.bayRef ? null : dotsInPlot(p))
  // Health flags inside the selected bay (viewer-removed dots excluded), with a count per reason for the card.
  const bayHealth = useMemo(() => {
    if (!healthRows || !selectedBay) return null
    const ring = selectedBay.boundary.coordinates[0]
    const removed = new Set(pointEdits.filter((e) => e.kind === 'remove').map((e) => ptKey(e.lat, e.lng)))
    let stressed = 0, sparse = 0
    const reasons = new Map<string, number>()
    for (const [lat, lng, kind, reason] of healthRows) {
      if (removed.has(ptKey(lat, lng)) || !pointInRing(lng, lat, ring)) continue
      if (kind === 'sparse') sparse++
      else stressed++
      for (const r of reason.split(', ')) reasons.set(r, (reasons.get(r) ?? 0) + 1)
    }
    return { stressed, sparse, reasons: Array.from(reasons.entries()).sort((a, b) => b[1] - a[1]) }
  }, [healthRows, selectedBay, pointEdits])
  // The name a published bay is shown by.
  //  - bay_ref must be unique across the share, so a link that carries two sites numbering their
  //    bays from 1 stores a site prefix in bay_ref ("M-9") and the plain number in bed_ref ("9"):
  //    the bed_ref is the name.
  //  - A structured bay_ref ("26-9" in bed "26", "L-6") is the bay's own name and is shown as is.
  //  - A bare running ref ("B1" in bed "2C") says nothing to the grower: the bay shows its bed.
  const bayName = (bayRef: string, bedRef?: string | null) => {
    if (!bedRef || bayRef === bedRef) return bayRef
    if (bayRef.endsWith(`-${bedRef}`) && !bayRef.startsWith(`${bedRef}-`)) return bedRef
    return bayRef.includes('-') ? bayRef : bedRef
  }
  // How a plot is titled on its card and in messages.
  const plotTitle = (p: SharePlot) =>
    p.bayRef ? `Bay ${bayName(p.bayRef, p.bedRef)}` : p.bedRef ? `Bay ${p.bedRef}` : p.block != null ? `Block ${p.block}` : p.species || 'Your plot'
  // The name shown for a work order's bay (its plot's display name when the plot is still on the link).
  const orderBayName = (o: { plotId?: string | null; bayRef?: string | null }) => {
    const plot = o.plotId ? plots.find((p) => p.id === o.plotId) : null
    return (plot?.bayRef && bayName(plot.bayRef, plot.bedRef)) || o.bayRef || '—'
  }

  // Draw the published bays: one colour for the client, confidence colours for
  // the reviewer view, the selected bay in yellow. Hover shows the bay and count.
  useEffect(() => {
    const layer = baysLayerRef.current
    if (!layer) return
    layer.clearLayers()
    if (!annot.block) return
    // With a bay open, dim everything else: a dark sheet over the map with the bay cut out of it.
    const selPlot = selectedBayId ? plots.find((p) => p.id === selectedBayId && p.bayRef) : null
    const selRing = selPlot?.boundary?.coordinates?.[0]
    if (selRing && !reviewer) {
      const world: [number, number][] = [[-85, -180], [-85, 180], [85, 180], [85, -180]]
      const hole = selRing.map(([lng, lat]) => [lat, lng] as [number, number])
      L.polygon([world, hole], { pane: 'bays', interactive: false, stroke: false, fillColor: '#08160f', fillOpacity: 0.45 }).addTo(layer)
    }
    for (const plot of plots) {
      const ring = plot.boundary?.coordinates?.[0]
      if (!plot.bayRef || !ring) continue
      // A bay counted on other flights only (e.g. the juniper block flown on its own date) stays off this flight's map.
      if (flightKey && plot.flightKeys?.length && !plot.flightKeys.includes(flightKey)) continue
      const coords = ring.map(([lng, lat]) => [lat, lng] as [number, number])
      const sel = plot.id === selectedBayId
      const color = sel ? (reviewer ? '#ffd600' : '#ffffff') : reviewer ? confidenceMeta(plot.countConfidence).color : '#ffffff'
      const polygon = L.polygon(coords, {
        pane: 'bays',
        // While plants are being added or removed, the dots need the clicks; while a plot is
        // being drawn, the map does (a bay would open its card under each corner click).
        interactive: !editingCount && !isDrawing,
        color,
        weight: sel ? 4 : reviewer ? 1.5 : 1,
        // Faint while zoomed out, where thousands of white outlines read as stripes over the photo.
        opacity: sel ? 1 : reviewer ? 0.9 : dotsHidden ? 0.2 : 0.55,
        fillColor: color,
        fillOpacity: sel ? (reviewer ? 0.25 : 0) : reviewer ? 0.15 : 0.03,
      })
      polygon.on('click', () => {
        setSelectedBayId(plot.id)
        setCorrectDraft(null)
        setOrderMsg('')
      })
      polygon.addTo(layer)
    }
  }, [plots, annot.block, selectedBayId, reviewer, editingCount, dotsHidden, isDrawing, flightKey])

  // Draw the species boxes. A box carries its name once it is wide enough on screen to hold it.
  const rgbOn = !!visible['rgb']
  useEffect(() => {
    const map = mapRef.current
    if (!map || !speciesBoxes || !showSpeciesBoxes || !rgbOn) return
    const group = L.layerGroup().addTo(map)
    const polys = speciesPolysRef.current
    const boxes = speciesBoxes.features.map((f) => {
      const p = f.properties
      const color = speciesColor(p)
      const poly = L.polygon(
        f.geometry.coordinates[0].map(([lng, lat]) => [lat, lng] as [number, number]),
        {
          pane: 'species',
          interactive: !editingCount && !isDrawing,
          color,
          weight: speciesNamed(p) ? 2 : 1,
          dashArray: speciesNamed(p) ? undefined : '4 4',
          fillColor: color,
          fillOpacity: speciesNamed(p) ? 0.15 : 0.03,
        }
      )
      const base: L.PathOptions = {
        color,
        weight: speciesNamed(p) ? 2 : 1,
        dashArray: speciesNamed(p) ? undefined : '4 4',
        fillOpacity: speciesNamed(p) ? 0.15 : 0.03,
      }
      polys.set(p.label, { poly, base })
      poly.on('click', () => {
        setSelectedBayId(null)
        setOrdersOpen(false)
        // A phone has no room for both the card and the inventory.
        if (window.innerWidth < 640) setInvOpen(false)
        setSelectedSpecies(p.label)
      })
      poly.addTo(group)
      return { poly, p, labelled: null as boolean | null }
    })
    const label = () => {
      for (const b of boxes) {
        const bb = b.poly.getBounds()
        const width = map.latLngToContainerPoint(bb.getNorthEast()).x - map.latLngToContainerPoint(bb.getSouthWest()).x
        const fits = speciesNamed(b.p) && width > speciesName(b.p).length * 6 + 12
        if (fits === b.labelled) continue
        b.labelled = fits
        b.poly.unbindTooltip()
        b.poly.bindTooltip(
          escapeHtml(speciesName(b.p)),
          fits ? { permanent: true, direction: 'center', className: 'plnt-species-label' } : { sticky: true }
        )
      }
    }
    label()
    map.on('zoomend', label)
    return () => {
      map.off('zoomend', label)
      map.removeLayer(group)
      polys.clear()
    }
  }, [speciesBoxes, showSpeciesBoxes, rgbOn, editingCount, isDrawing])

  // The card closes when its box goes off the map or a bay is opened instead.
  useEffect(() => {
    if (!showSpeciesBoxes || !rgbOn || editingCount || isDrawing || selectedBayId) setSelectedSpecies(null)
  }, [showSpeciesBoxes, rgbOn, editingCount, isDrawing, selectedBayId])
  // Pick out the open box along its own edges.
  useEffect(() => {
    const hit = selectedSpecies ? speciesPolysRef.current.get(selectedSpecies) : undefined
    if (!hit) return
    hit.poly.setStyle({ color: '#ffffff', weight: 4, dashArray: undefined, fillOpacity: 0.3 }).bringToFront()
    return () => {
      hit.poly.setStyle(hit.base)
    }
  }, [selectedSpecies])
  const speciesCard = selectedSpecies
    ? speciesBoxes?.features.find((f) => f.properties.label === selectedSpecies)?.properties ?? null
    : null

  const speciesLines = useMemo(() => speciesBoxLines(speciesBoxes), [speciesBoxes])
  // Flag counts per species box label and per drawn plot id.
  const invHealth = useMemo(() => {
    const out = new Map<string, { stressed: number; sparse: number }>()
    if (!healthRows || !speciesBoxes) return out
    const removed = new Set(pointEdits.filter((e) => e.kind === 'remove').map((e) => ptKey(e.lat, e.lng)))
    const areas: [string, number[][]][] = [
      ...speciesBoxes.features.map((f): [string, number[][]] => [`box:${f.properties.label}`, f.geometry.coordinates[0]]),
      ...plots
        .filter((p) => !!p.species && !!p.boundary?.coordinates?.[0])
        .map((p): [string, number[][]] => [`plot:${p.id}`, p.boundary.coordinates[0]]),
    ]
    for (const [lat, lng, kind] of healthRows) {
      if (removed.has(ptKey(lat, lng))) continue
      for (const [id, ring] of areas) {
        if (!pointInRing(lng, lat, ring)) continue
        const h = out.get(id) ?? { stressed: 0, sparse: 0 }
        if (kind === 'sparse') h.sparse++
        else h.stressed++
        out.set(id, h)
      }
    }
    return out
  }, [healthRows, speciesBoxes, plots, pointEdits])
  const healthSum = (ids: string[], kind: 'stressed' | 'sparse') => ids.reduce((t, id) => t + (invHealth.get(id)?.[kind] ?? 0), 0)
  // Show species boxes on the map from an inventory line: frame them, and open the card when it is one box.
  const showSpeciesOnMap = (labels: string[]) => {
    const map = mapRef.current
    const rings = (speciesBoxes?.features ?? [])
      .filter((f) => labels.includes(f.properties.label))
      .flatMap((f) => f.geometry.coordinates[0])
    if (!map || !rings.length) return
    setVisible((v) => ({ ...v, rgb: true }))
    setShowSpeciesBoxes(true)
    setAnnot((p) => ({ ...p, species: true })) // the one species switch covers drawn species plots too
    setSelectedBayId(null)
    setSelectedSpecies(labels.length === 1 ? labels[0] : null)
    const size = map.getSize()
    const wide = size.x >= 640
    if (!wide) setInvOpen(false)
    const card = labels.length === 1
    map.fitBounds(L.latLngBounds(rings.map(([lng, lat]) => [lat, lng] as [number, number])), {
      paddingTopLeft: [wide && card ? 22 * 16 + 48 : 32, wide ? 64 : 96],
      paddingBottomRight: [32, (wide ? Math.round(size.y * Math.min(invFrac, 0.7)) : card ? Math.round(size.y * 0.6) : 72) + 16],
      maxZoom: 22,
    })
    // A full-height sheet would hide the map the line was just shown on.
    if (wide && invFrac > 0.7) setInvFrac(0.5)
  }

  // Frame a bay and select it (from the orders sheet).
  const goToBay = useCallback(
    (plotId: string | null) => {
      const plot = plotId ? plots.find((p) => p.id === plotId) : null
      if (!plot) return
      setSelectedBayId(plot.id)
      setOrdersOpen(false)
      const ring = plot.boundary?.coordinates?.[0]
      const map = mapRef.current
      if (!ring || !map) return
      const bounds = L.latLngBounds(ring.map(([lng, lat]) => [lat, lng] as [number, number]))
      // Keep the bay clear of the bay panel: beside it on a wide screen, above it on a phone.
      const size = map.getSize()
      const wide = size.x >= 640
      // A phone has no room for both: the bay panel takes the bottom of the screen from the inventory.
      if (!wide && invOpen) setInvOpen(false)
      const invPx = wide && invOpen ? Math.round(size.y * invFrac) : 0
      map.fitBounds(bounds, {
        paddingTopLeft: [wide ? 22 * 16 + 48 : 24, 96],
        paddingBottomRight: [32, (wide ? 72 : Math.round(size.y * 0.6) + 24) + invPx],
        maxZoom: 22,
      })
    },
    [plots, invOpen, invFrac]
  )

  // A shared bay link (?bay=<bay ref>) opens that bay once the bays load.
  const bayParamDoneRef = useRef(false)
  useEffect(() => {
    if (bayParamDoneRef.current || !plots.length) return
    bayParamDoneRef.current = true
    const want = new URLSearchParams(window.location.search).get('bay')
    if (!want) return
    const p = plots.find(
      (q) => q.bayRef === want && (!flightKey || !q.flightKeys?.length || q.flightKeys.includes(flightKey))
    )
    if (p) goToBay(p.id)
  }, [plots, flightKey, goToBay])

  // Copy a link that opens this bay (and its flight) for anyone on the share.
  const [bayLinkCopied, setBayLinkCopied] = useState(false)
  const [bayLinkShown, setBayLinkShown] = useState('') // shown to copy by hand when the clipboard is blocked
  const copyBayLink = useCallback(
    async (bayRef: string) => {
      const u = new URL(window.location.href)
      u.search = ''
      u.searchParams.set('bay', bayRef)
      if (flightKey) u.searchParams.set('flight', flightKey)
      try {
        await navigator.clipboard.writeText(u.toString())
        setBayLinkCopied(true)
        setTimeout(() => setBayLinkCopied(false), 2000)
      } catch {
        setBayLinkShown(u.toString())
      }
    },
    [flightKey]
  )

  const createOrder = useCallback(async () => {
    if (!selectedBay || !data.accessToken) return
    setOrderBusy(true)
    setOrderMsg('')
    try {
      const res = await fetch(`/api/share/${token}/work-orders?k=${encodeURIComponent(data.accessToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plotId: selectedBay.id, task: orderTask, note: orderNote, email: viewerEmail }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error || 'Could not create the work order.')
      setOrders((prev) => [body.order, ...prev])
      setOrderNote('')
      setOrderMsg(`Work order created for ${plotTitle(selectedBay)}. It is in the Orders list.`)
    } catch (e: any) {
      setOrderMsg(e?.message || 'Could not create the work order.')
    } finally {
      setOrderBusy(false)
    }
  }, [selectedBay, data.accessToken, token, orderTask, orderNote, viewerEmail])

  // A walkthrough count check ("looks right" or the viewer's own number) is filed
  // as a work order on the step's area, so it lands in the Orders list for PLNT.
  const sendTourCheck = useCallback(
    async (step: TourStep, count: number | null) => {
      if (!data.accessToken) throw new Error('Not signed in to this share.')
      const ring = step.polygon?.coordinates?.[0]
      const location = ring ? (([lng, lat]) => ({ lat, lng }))(ringCentroid(ring)) : undefined
      const note =
        `Count check, ${step.title}: flight count ${step.ours?.toLocaleString() ?? '—'}. ` +
        (count == null ? 'Viewer says it looks right.' : `Viewer counted ${count.toLocaleString()}.`)
      const res = await fetch(`/api/share/${token}/work-orders?k=${encodeURIComponent(data.accessToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bayRef: step.verify?.bay_ref ?? step.title, task: 'other', note, location, email: viewerEmail }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error || 'Could not send the count.')
      setOrders((prev) => [body.order, ...prev])
    },
    [data.accessToken, token, viewerEmail]
  )

  const setOrderStatus = useCallback(
    async (order: WorkOrder, status: 'open' | 'done') => {
      if (!data.accessToken) return
      setOrders((prev) => prev.map((o) => (o.id === order.id ? { ...o, status } : o))) // optimistic
      try {
        const res = await fetch(`/api/share/${token}/work-orders?k=${encodeURIComponent(data.accessToken)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: order.id, status, email: viewerEmail }),
        })
        if (!res.ok) throw new Error()
      } catch {
        setOrders((prev) => prev.map((o) => (o.id === order.id ? { ...o, status: order.status } : o)))
      }
    },
    [data.accessToken, token, viewerEmail]
  )

  // Confirm the published count as it stands, or correct it with a number.
  const reviewCount = useCallback(
    async (action: 'confirm' | 'correct') => {
      if (!selectedBay || !data.accessToken) return
      const n = action === 'correct' ? Number.parseInt(correctDraft ?? '', 10) : null
      if (action === 'correct' && (!Number.isFinite(n) || (n as number) < 0)) return
      setCountBusy(true)
      try {
        const res = await fetch(`/api/share/${token}/plot-counts?k=${encodeURIComponent(data.accessToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plotId: selectedBay.id, action, plantCount: n, email: viewerEmail }),
        })
        if (!res.ok) throw new Error()
        setPlots((prev) =>
          prev.map((p) =>
            p.id === selectedBay.id
              ? { ...p, countConfidence: 'verified', ...(action === 'correct' ? { plantCount: n as number, countMethod: 'reviewer corrected' } : {}) }
              : p
          )
        )
        setCorrectDraft(null)
      } catch {
        // Leave the card as it was; the reviewer can retry.
      } finally {
        setCountBusy(false)
      }
    },
    [selectedBay, data.accessToken, token, correctDraft, viewerEmail]
  )

  // Save a published bay's species and container size. Only those two keys are sent
  // (the route ignores anything else on a bay), so its name, block, outline and count stay put.
  const saveBayDetails = useCallback(async () => {
    if (!bayEdit || !data.accessToken) return
    const size = bayEdit.size.trim()
    if (size && !(Number(size) > 0)) {
      setBayEditError('Container size must be a number of gallons.')
      return
    }
    setBayEditBusy(true)
    setBayEditError('')
    try {
      const res = await fetch(`/api/share/${token}/plots?k=${encodeURIComponent(data.accessToken)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bayEdit.id, species: bayEdit.species, size }),
      })
      const body = await res.json()
      if (!res.ok) {
        setBayEditError(body.error || 'Could not save changes.')
        return
      }
      // Merge rather than replace: the PATCH response has no flightKeys.
      setPlots((prev) => prev.map((p) => (p.id === body.plot.id ? { ...p, ...body.plot } : p)))
      setBayEdit(null)
    } catch {
      setBayEditError('Something went wrong. Please try again.')
    } finally {
      setBayEditBusy(false)
    }
  }, [bayEdit, data.accessToken, token])

  // Tear down an in-progress drawing: remove map handlers + temporary layers.
  const teardownDraw = useCallback(() => {
    const map = mapRef.current
    if (!map) return
    const h = (map as any)._sharePlotDraw
    if (h) {
      map.off('click', h.handleClick)
      map.off('dblclick', h.handleDbl)
      map.off('contextmenu', h.handleCtx)
      map.off('mousemove', h.handleMove)
      ;(map as any)._sharePlotDraw = null
    }
    map.doubleClickZoom.enable()
    drawPolygonRef.current?.remove()
    drawPolygonRef.current = null
    rubberBandRef.current?.remove()
    rubberBandRef.current = null
    closingLineRef.current?.remove()
    closingLineRef.current = null
    drawMarkersRef.current.forEach((m) => m.remove())
    drawMarkersRef.current = []
  }, [])

  // Finish the polygon and open the tag form (if it has enough points).
  const finishDrawing = useCallback(() => {
    const points = drawPointsRef.current.slice()
    teardownDraw()
    drawPointsRef.current = []
    setIsDrawing(false)
    if (points.length < 3) return
    const ring = points.map((p) => [p.lng, p.lat])
    ring.push(ring[0]) // close the polygon
    setForm({ block: '', size: '', species: '', readinessDate: '', plantedDate: '', manualCount: '', bay: '' })
    setSaveError('')
    setDraft({ boundary: { type: 'Polygon', coordinates: [ring] }, areaAcres: plotAreaAcres(points) })
  }, [teardownDraw])

  const cancelDrawing = useCallback(() => {
    teardownDraw()
    drawPointsRef.current = []
    setIsDrawing(false)
  }, [teardownDraw])

  // Enter/exit count-correction mode. Defined here (after cancelDrawing) so the
  // two modes can cleanly exclude each other.
  const startEditCount = useCallback(() => {
    if (isDrawing) cancelDrawing() // count editing and plot drawing are mutually exclusive
    setVisible((p) => ({ ...p, rgb: true }))
    setShowPoints(true) // you need the dots visible to remove them
    setEraseTool(null) // always open on the one-at-a-time tool
    setEditingCount(true)
  }, [isDrawing, cancelDrawing])
  const stopEditCount = useCallback(() => {
    cancelAreaSel()
    setEraseTool(null)
    setEditingCount(false)
  }, [cancelAreaSel])

  // Begin click-to-add-points drawing in a given layer's mode. The mode decides
  // which fields the tag form collects (block+size vs species+readiness).
  const startDrawing = useCallback((mode: 'block' | 'species') => {
    const map = mapRef.current
    if (!map) return
    // Count editing and plot drawing are mutually exclusive.
    setEditingCount(false)
    setEraseTool(null)
    cancelAreaSel()
    setDrawMode(mode)
    setDraft(null)
    setSaveError('')
    setIsDrawing(true)
    drawPointsRef.current = []
    drawMarkersRef.current.forEach((m) => m.remove())
    drawMarkersRef.current = []

    const handleClick = (e0: L.LeafletMouseEvent) => {
      // While a walkthrough guide is showing, a click near one of its corners lands exactly on it.
      let latlng = e0.latlng
      const guide = tourGuideRef.current
      if (guide?.length) {
        const here0 = map.latLngToContainerPoint(latlng)
        let best: L.LatLng | null = null
        let bestD = 18
        for (const v of guide) {
          const d = map.latLngToContainerPoint(v).distanceTo(here0)
          if (d < bestD) { bestD = d; best = v }
        }
        if (best) latlng = best
      }
      const e = { ...e0, latlng } as L.LeafletMouseEvent
      // Close the shape by clicking back on the first vertex (needs >= 3 points).
      if (drawPointsRef.current.length >= 3) {
        const first = map.latLngToContainerPoint(drawPointsRef.current[0])
        const here = map.latLngToContainerPoint(e.latlng)
        if (first.distanceTo(here) <= 14) {
          finishDrawing()
          return
        }
      }
      const isFirst = drawPointsRef.current.length === 0
      drawPointsRef.current.push(e.latlng)
      // The first vertex is drawn larger/hollow so it reads as the "click to close" target.
      const marker = L.circleMarker(e.latlng, {
        pane: 'drawing',
        interactive: false,
        radius: isFirst ? 7 : 5,
        fillColor: isFirst ? '#ffffff' : DEFAULT_PLOT_COLOR,
        color: isFirst ? DEFAULT_PLOT_COLOR : '#fff',
        weight: isFirst ? 3 : 2,
        opacity: 1,
        fillOpacity: 1,
      }).addTo(map)
      drawMarkersRef.current.push(marker)
      drawPolygonRef.current?.remove()
      if (drawPointsRef.current.length >= 2) {
        drawPolygonRef.current = L.polygon(drawPointsRef.current, {
          pane: 'drawing',
          interactive: false,
          color: DEFAULT_PLOT_COLOR,
          weight: 4, // as heavy as a walkthrough guide, so the traced edge reads on top of it
          fillColor: DEFAULT_PLOT_COLOR,
          fillOpacity: 0.1,
          dashArray: '8, 6',
        }).addTo(map)
      }
    }
    const handleDbl = (e: L.LeafletMouseEvent) => {
      L.DomEvent.stopPropagation(e.originalEvent)
      finishDrawing()
    }
    const handleCtx = (e: L.LeafletMouseEvent) => {
      L.DomEvent.preventDefault(e.originalEvent)
      finishDrawing()
    }
    const handleMove = (e: L.LeafletMouseEvent) => {
      const pts = drawPointsRef.current
      if (pts.length === 0) return
      rubberBandRef.current?.remove()
      rubberBandRef.current = L.polyline([pts[pts.length - 1], e.latlng], {
        pane: 'drawing',
        interactive: false,
        color: DEFAULT_PLOT_COLOR,
        weight: 3,
        dashArray: '8, 8',
        opacity: 0.7,
      }).addTo(map)
      if (pts.length >= 2) {
        closingLineRef.current?.remove()
        closingLineRef.current = L.polyline([e.latlng, pts[0]], {
          pane: 'drawing',
          interactive: false,
          color: DEFAULT_PLOT_COLOR,
          weight: 2,
          dashArray: '3, 6',
          opacity: 0.4,
        }).addTo(map)
      }
    }

    map.on('click', handleClick)
    map.on('dblclick', handleDbl)
    map.on('contextmenu', handleCtx)
    map.on('mousemove', handleMove)
    map.doubleClickZoom.disable()
    ;(map as any)._sharePlotDraw = { handleClick, handleDbl, handleCtx, handleMove }
  }, [finishDrawing, cancelAreaSel])

  const discardDraft = () => {
    setDraft(null)
    setEditing(null)
    setSaveError('')
  }

  // Open the tag form pre-filled to edit a saved plot's fields (not its boundary).
  const startEdit = useCallback((plot: SharePlot) => {
    setDrawMode(plot.species ? 'species' : 'block')
    setForm({
      block: plot.block != null ? String(plot.block) : '',
      size: plot.size != null ? String(plot.size) : '',
      species: plot.species || '',
      readinessDate: plot.readinessDate || '',
      plantedDate: plot.plantedDate || '',
      manualCount: plot.manualCount != null ? String(plot.manualCount) : '',
      bay: !plot.bayRef && plot.bedRef ? plot.bedRef : '',
    })
    setSaveError('')
    setDraft(null)
    setEditing(plot)
  }, [])

  const savePlot = useCallback(async () => {
    if (!draft || !data.accessToken) return
    // The draw mode (which Draw button was used) decides the required fields.
    if (drawMode === 'block' && (!form.block.trim() || !form.size.trim())) {
      setSaveError('Block and container size are both required.')
      return
    }
    if (drawMode === 'species' && !form.species.trim()) {
      setSaveError('Species is required.')
      return
    }
    setSaving(true)
    setSaveError('')
    try {
      const res = await fetch(`/api/share/${token}/plots?k=${encodeURIComponent(data.accessToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          boundary: draft.boundary,
          areaAcres: draft.areaAcres,
          // Only the drawn layer's fields are saved (block+size, or species+readiness).
          block: drawMode === 'block' ? form.block : undefined,
          // Pot size is required for a block and optional for a species plot (mixed-size blocks).
          size: form.size,
          species: drawMode === 'species' ? form.species : undefined,
          bedRef: drawMode === 'species' ? form.bay : undefined,
          readinessDate: drawMode === 'species' ? form.readinessDate : undefined,
          plantedDate: drawMode === 'species' && form.plantedDate ? form.plantedDate : undefined,
          manualCount: drawMode === 'species' ? form.manualCount : undefined,
          email: viewerEmail,
        }),
      })
      const body = await res.json()
      if (!res.ok) {
        setSaveError(body.error || 'Could not save plot.')
        return
      }
      setPlots((prev) => [...prev, body.plot])
      setDraft(null)
    } catch {
      setSaveError('Something went wrong. Please try again.')
    } finally {
      setSaving(false)
    }
  }, [draft, data.accessToken, token, drawMode, form, viewerEmail])

  // Save edits to an existing plot's fields (PATCH — boundary stays put).
  const updatePlot = useCallback(async () => {
    if (!editing || !data.accessToken) return
    if (drawMode === 'block' && (!form.block.trim() || !form.size.trim())) {
      setSaveError('Block and container size are both required.')
      return
    }
    if (drawMode === 'species' && !form.species.trim()) {
      setSaveError('Species is required.')
      return
    }
    setSaving(true)
    setSaveError('')
    try {
      const res = await fetch(`/api/share/${token}/plots?k=${encodeURIComponent(data.accessToken)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editing.id,
          block: drawMode === 'block' ? form.block : undefined,
          // Pot size is required for a block and optional for a species plot (mixed-size blocks).
          size: form.size,
          species: drawMode === 'species' ? form.species : undefined,
          bedRef: drawMode === 'species' ? form.bay : undefined,
          readinessDate: drawMode === 'species' ? form.readinessDate : undefined,
          // Sent only when there is or was a date, so editing works before the column exists.
          plantedDate: drawMode === 'species' && (form.plantedDate || editing.plantedDate) ? form.plantedDate : undefined,
          manualCount: drawMode === 'species' ? form.manualCount : undefined,
        }),
      })
      const body = await res.json()
      if (!res.ok) {
        setSaveError(body.error || 'Could not save changes.')
        return
      }
      setPlots((prev) => prev.map((p) => (p.id === body.plot.id ? body.plot : p)))
      setEditing(null)
    } catch {
      setSaveError('Something went wrong. Please try again.')
    } finally {
      setSaving(false)
    }
  }, [editing, data.accessToken, token, drawMode, form])

  const deletePlot = useCallback(
    async (id: string) => {
      setPlots((prev) => prev.filter((p) => p.id !== id)) // optimistic
      if (!data.accessToken) return
      try {
        await fetch(
          `/api/share/${token}/plots?k=${encodeURIComponent(data.accessToken)}&id=${encodeURIComponent(id)}`,
          { method: 'DELETE' }
        )
      } catch {
        // Optimistic removal stands; a reload will reconcile if it failed.
      }
    },
    [data.accessToken, token]
  )

  // Orient each plot label along the plot's longest edge and shrink the font so
  // it fits that edge on one line; hide it when it would be unreadably small (the
  // viewer can still click the plot to see its details). Leaflet centers the
  // label box on the plot; we only rotate the inner text. Recomputed on zoom.
  const fitPlotLabels = useCallback(() => {
    const map = mapRef.current
    const layer = plotsLayerRef.current
    if (!map || !layer) return
    const REF = 12 // reference font size used to measure the label's natural width
    const view = map.getBounds()
    layer.eachLayer((lyr) => {
      const poly = lyr as L.Polygon
      const tt = poly.getTooltip?.()
      const el = tt?.getElement?.() as HTMLElement | undefined
      if (!tt || !el) return
      // Off-screen labels don't need updating.
      if (!view.intersects(poly.getBounds())) {
        el.style.display = 'none'
        return
      }

      // Cache the label text and its natural width at REF (both zoom-independent).
      if (!el.dataset.txt) el.dataset.txt = (el.textContent || '').trim()
      const text = el.dataset.txt
      let natural = Number(el.dataset.natw || 0)
      if (!natural) {
        const sp = el.querySelector('.plnt-label-inner') as HTMLElement | null
        if (sp) {
          sp.style.fontSize = `${REF}px`
          natural = sp.scrollWidth
          el.dataset.natw = String(natural)
        }
      }
      if (!text || !natural) return

      // Longest polygon edge in screen pixels → text budget + angle (angle is
      // constant across zoom; only the pixel length scales).
      const ringLL = poly.getLatLngs()[0] as L.LatLng[]
      if (!Array.isArray(ringLL) || ringLL.length < 2) return
      let bestLen = 0
      let bestAng = 0
      for (let i = 0; i < ringLL.length; i++) {
        const a = map.latLngToContainerPoint(ringLL[i])
        const c = map.latLngToContainerPoint(ringLL[(i + 1) % ringLL.length])
        const len = Math.hypot(c.x - a.x, c.y - a.y)
        if (len > bestLen) {
          bestLen = len
          bestAng = Math.atan2(c.y - a.y, c.x - a.x)
        }
      }
      let deg = (bestAng * 180) / Math.PI
      if (deg > 90) deg -= 180
      else if (deg < -90) deg += 180

      const avail = bestLen - 8
      if (avail < 16 || REF * (avail / natural) < 7) {
        el.style.display = 'none'
        return
      }
      const fs = Math.min(16, Math.round(REF * (avail / natural)))
      const sig = `${fs}|${Math.round(deg)}`
      if (el.style.display !== 'none' && el.dataset.sig === sig) return // unchanged
      el.dataset.sig = sig
      el.style.display = ''
      // Re-render the label content (re-centers the box) with the fitted font + rotation.
      poly.setTooltipContent(
        `<span class="plnt-label-inner" style="font-size:${fs}px;transform:rotate(${deg.toFixed(1)}deg)">${escapeHtml(text)}</span>`
      )
    })
  }, [])

  // Redraw saved plots whenever the set changes or an annotation toggle flips
  // (toggles change the color/label, so we rebuild the layer).
  useEffect(() => {
    const layer = plotsLayerRef.current
    if (!layer) return
    layer.clearLayers()
    for (let idx = 0; idx < plots.length; idx++) {
      const plot = plots[idx]
      const ring = plot.boundary?.coordinates?.[0]
      if (!ring) continue
      if (plot.bayRef) continue // published bays have their own layer
      // Only draw the boundary if at least one active layer applies to it, so
      // toggling Block/Size/Species off hides the boundaries that relied on it.
      const parts = activePlotParts(plot, annot)
      if (parts.length === 0) continue
      const coords = ring.map(([lng, lat]) => [lat, lng] as [number, number])
      const color = plotColor(plot, annot, idx)
      const colored: L.PathOptions = { color, weight: 2, opacity: 1, fillColor: color, fillOpacity: 0.2 }
      // With a walkthrough, only its blocks are colored; the rest are plain
      // outlines (like the bays) that take their color while their popup is open.
      const tourBlocks = tour?.inventory_blocks?.length ? new Set(tour.inventory_blocks) : null
      const plain = !!tourBlocks && annot.block && !(plot.block != null && tourBlocks.has(plot.block))
      const muted: L.PathOptions = { color: '#ffffff', weight: 1, opacity: 0.55, fillColor: '#ffffff', fillOpacity: 0.03 }
      // While a new plot is being drawn, existing plots let the clicks through to the map
      // (a species plot is drawn inside a block, so the block would otherwise swallow every corner).
      // A click opens the same card a published bay does (count, confirm/correct, work order,
      // plus Edit / Delete for a drawn plot); the selected plot shows its colour and a heavier edge.
      const sel = plot.id === selectedBayId
      const style = sel ? { ...colored, weight: 3, color: '#ffd600' } : plain ? muted : colored
      const polygon = L.polygon(coords, { pane: 'plots', interactive: !isDrawing, ...style })
      polygon.on('click', () => {
        setSelectedBayId(plot.id)
        setCorrectDraft(null)
        setOrderMsg('')
      })

      // On-map label shows block/size only — species is view-on-click (popup),
      // since species names are too long to read inside the plots. Species plots
      // stay drawn + clickable (no text label).
      const mapLabel = [
        annot.block && plot.block != null ? `Block ${plot.block}` : null,
        annot.size && plot.size != null ? `${plot.size}-Gallon` : null,
      ]
        .filter(Boolean)
        .join(' -- ')
      // Plain (non-walkthrough) blocks carry no on-map label; their popup names them.
      if (mapLabel && !plain) {
        polygon.bindTooltip(`<span class="plnt-label-inner">${escapeHtml(mapLabel)}</span>`, {
          permanent: true,
          direction: 'center',
          className: 'plnt-plot-label',
        })
      }
      layer.addLayer(polygon)
      // A walkthrough pill can point at a numbered block ("plot-12").
      if (plot.block != null) polygon.getElement()?.setAttribute('data-tour', `plot-${plot.block}`)
    }
    fitPlotLabels()
  }, [plots, annot, deletePlot, startEdit, fitPlotLabels, tour, isDrawing, selectedBayId])

  // Re-fit labels to their boundaries as the map zooms.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const handler = () => fitPlotLabels()
    map.on('zoomend', handler)
    return () => {
      map.off('zoomend', handler)
    }
  }, [fitPlotLabels])

  // When the inventory opens, fetch the plant points once and count how many
  // fall inside each plot's boundary — same point-in-polygon as the dashboard.
  useEffect(() => {
    if (!invOpen) return
    let cancelled = false
    const run = async () => {
      if (rgbLayer?.pointsUrl && !pointsDataRef.current) {
        setInvCounting(true)
        try {
          const res = await fetch(rgbLayer.pointsUrl)
          pointsDataRef.current = await res.json()
        } catch {
          /* no points file — counts stay unavailable */
        }
        if (!cancelled) setInvCounting(false)
      }
      if (cancelled) return
      const base = pointsDataRef.current
      if (!base) {
        setInvCounts(null)
        return
      }
      // Count against the corrected set so the drawer agrees with the badge.
      const removedKeys = new Set(
        pointEdits.filter((e) => e.kind === 'remove').map((e) => ptKey(e.lat, e.lng))
      )
      const pts: [number, number][] = base.filter(([lat, lng]) => !removedKeys.has(ptKey(lat, lng)))
      for (const a of pointEdits) if (a.kind === 'add') pts.push([a.lat, a.lng])
      // Only hand-drawn plots feed the inventory; published bays bring their own
      // counts. The bounding-box test skips the ring walk for almost every dot,
      // which keeps a 350k-dot share from freezing the page when the drawer opens.
      const counts: Record<string, number> = {}
      for (const plot of plots) {
        if (plot.bayRef) continue
        const ring = plot.boundary?.coordinates?.[0]
        let c = 0
        if (ring) {
          let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity
          for (const [lng, lat] of ring) {
            if (lng < minLng) minLng = lng
            if (lng > maxLng) maxLng = lng
            if (lat < minLat) minLat = lat
            if (lat > maxLat) maxLat = lat
          }
          for (const [lat, lng] of pts) {
            if (lat < minLat || lat > maxLat || lng < minLng || lng > maxLng) continue
            if (pointInRing(lng, lat, ring)) c++
          }
        }
        counts[plot.id] = c
      }
      if (!cancelled) setInvCounts(counts)
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [invOpen, plots, rgbLayer, pointEdits])

  // Drag the sheet's top edge to resize it (clamped between a peek and full screen).
  const startInvResize = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('button')) return // let header buttons click
    e.preventDefault()
    const root = rootRef.current
    if (!root) return
    const rect = root.getBoundingClientRect()
    const move = (ev: PointerEvent) => {
      const frac = (rect.bottom - ev.clientY) / rect.height
      setInvFrac(Math.max(0.2, Math.min(1, frac)))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // Inventory rows = species plots, plus any block that has no species plot
  // drawn inside it yet. A species is drawn inside a block, so it inherits that
  // block's number + size (found by which block boundary its centroid falls
  // inside). A block with no species still has a count — its dots — so it gets
  // a line of its own (species "—") rather than vanishing from the table.
  // Published bays (bayRef) show their counts on the bay card and stay out of
  // the inventory, except on a flight PLNT switched on for it (inventory_bays on the
  // RGB layer): there a bay tagged with a species is listed with its published count,
  // and only if it was counted on that flight (e.g. tree species blocks). A walkthrough may name the blocks the inventory lists
  // (`inventory_blocks`, e.g. only the hand-counted ones); species plots that
  // fall outside those blocks drop out with them.
  const invBlockSet = tour?.inventory_blocks?.length ? new Set(tour.inventory_blocks) : null
  const blockPlots = plots.filter(
    (p) => p.block != null && !p.bayRef && (!invBlockSet || invBlockSet.has(p.block))
  )
  const bayOnThisFlight = (p: SharePlot) =>
    !!rgbLayer?.inventoryBays && !!p.bayRef && !!flightKey && !!p.flightKeys?.includes(flightKey)
  const speciesRows = plots
    .filter((p) => !!p.species && (!p.bayRef || bayOnThisFlight(p)))
    .map((sp) => {
      const ring = sp.boundary?.coordinates?.[0]
      // A plot that is its own block (numbered and tagged with a species) is that block;
      // otherwise an odd-shaped plot's centroid can land in a neighbour and leave its own
      // block listed again as a blank "—" line.
      let block: SharePlot | null = blockPlots.includes(sp) ? sp : null
      if (!block && ring) {
        const [clng, clat] = ringCentroid(ring)
        block =
          blockPlots.find((b) => {
            const br = b.boundary?.coordinates?.[0]
            return br ? pointInRing(clng, clat, br) : false
          }) || null
      }
      return {
        id: sp.id,
        species: sp.species ?? null,
        // A species plot's own pot size wins over its block's (one block can hold mixed sizes).
        size: sp.size ?? block?.size ?? null,
        block: block?.block ?? null,
        blockId: block?.id ?? null,
        // the bay/bed the viewer named for this plot (or a published bay's name), shown when it has no block
        bay: sp.bayRef ? bayName(sp.bayRef, sp.bedRef) : sp.bedRef ?? null,
        published: !!sp.bayRef,
        readinessDate: sp.readinessDate ?? null,
        plantedDate: sp.plantedDate ?? null,
      }
    })
  const blocksWithSpecies = new Set(speciesRows.map((r) => r.blockId).filter(Boolean))
  const inventoryRows = [
    // A walkthrough's block list limits hand-drawn plots only; published species bays always stay.
    ...speciesRows.filter((r) => !invBlockSet || r.blockId || r.published),
    ...blockPlots
      .filter((b) => !blocksWithSpecies.has(b.id))
      .map((b) => ({
        id: b.id,
        // A walkthrough can name these species-less block lines (e.g. "Test Blocks").
        species: (tour?.inventory_species ?? null) as string | null,
        size: b.size ?? null,
        block: b.block ?? null,
        blockId: b.id,
        bay: null as string | null,
        readinessDate: b.readinessDate ?? null,
        plantedDate: b.plantedDate ?? null,
      })),
  ]

  // Group the species plots by (block, size, species) so every unique combination
  // is a single line — the count is summed across all of that combination's plots.
  // Sorted species -> size -> block (matching the column order) instead of one
  // line per drawn plot.
  type InvGroup = {
    key: string
    species: string | null
    size: number | null
    block: number | null
    bay: string | null
    plotIds: string[]
    readiness: string[]
    planted: string[]
  }
  const inventoryGroups = Object.values(
    inventoryRows.reduce((acc: Record<string, InvGroup>, r) => {
      // Plots with no block are split by the bay the viewer named, so each bay gets its own row.
      const bay = r.block == null ? r.bay ?? null : null
      const key = `${r.block ?? ''}|${bay ?? ''}|${r.size ?? ''}|${(r.species ?? '').trim().toLowerCase()}`
      if (!acc[key]) {
        acc[key] = { key, species: r.species, size: r.size, block: r.block, bay, plotIds: [], readiness: [], planted: [] }
      }
      acc[key].plotIds.push(r.id)
      if (r.readinessDate) acc[key].readiness.push(r.readinessDate)
      if (r.plantedDate) acc[key].planted.push(r.plantedDate)
      return acc
    }, {})
  )
    .map((g) => ({
      key: g.key,
      species: g.species,
      size: g.size,
      block: g.block,
      bay: g.bay,
      plotIds: g.plotIds,
      // Earliest readiness across the group (ISO dates sort chronologically).
      readinessDate: g.readiness.length ? g.readiness.slice().sort()[0] : null,
      // Earliest planting across the group.
      plantedDate: g.planted.length ? g.planted.slice().sort()[0] : null,
    }))
    .sort(
      (a, b) =>
        (a.species ?? '').localeCompare(b.species ?? '') ||
        (a.size ?? Infinity) - (b.size ?? Infinity) ||
        (a.block ?? Infinity) - (b.block ?? Infinity)
    )

  // A plot's count: an operator-entered number wins over the point-in-polygon
  // result. Entered counts don't need points.json, so a group containing one
  // still totals even when the imagery counts aren't available (or haven't
  // loaded) — otherwise a hand-counted block would read as "—" forever.
  const manualById: Record<string, number> = {}
  for (const p of plots) if (p.manualCount != null) manualById[p.id] = p.manualCount
  // A published bay listed in the inventory brings its own (published) count; it is never counted from the dots.
  const publishedById: Record<string, number> = {}
  for (const p of plots) if (p.bayRef && p.plantCount != null) publishedById[p.id] = p.plantCount
  const anyManual = (ids: string[]) => ids.some((id) => manualById[id] != null)
  // A row can be totalled before the dots load when every plot in it has an entered or published count.
  const countKnown = (ids: string[]) => ids.some((id) => manualById[id] != null || publishedById[id] != null)
  const allManual = (ids: string[]) => ids.length > 0 && ids.every((id) => manualById[id] != null)
  const plotCount = (id: string) => manualById[id] ?? publishedById[id] ?? invCounts?.[id] ?? 0

  // Total plant count for a grouped row = sum of its plots' individual counts.
  const groupCount = (g: { plotIds: string[] }) =>
    invCounts || countKnown(g.plotIds) ? g.plotIds.reduce((sum, id) => sum + plotCount(id), 0) : null

  // How a row's number was arrived at, for the CSV and the drawer's marker.
  const countSource = (ids: string[]): 'entered' | 'mixed' | 'detected' =>
    allManual(ids) ? 'entered' : anyManual(ids) ? 'mixed' : 'detected'

  // Roll the block-level groups up to one line per (species, size) — the day-to-day
  // view. Each keeps its per-block breakdown for the expandable drill-down. Sorted
  // species -> size.
  type SizeGroup = {
    key: string
    species: string | null
    size: number | null
    blocks: typeof inventoryGroups
    readiness: string[]
    planted: string[]
  }
  const speciesSizeGroups = Object.values(
    inventoryGroups.reduce((acc: Record<string, SizeGroup>, g) => {
      const key = `${g.size ?? ''}|${(g.species ?? '').trim().toLowerCase()}`
      if (!acc[key]) acc[key] = { key, species: g.species, size: g.size, blocks: [], readiness: [], planted: [] }
      acc[key].blocks.push(g)
      if (g.readinessDate) acc[key].readiness.push(g.readinessDate)
      if (g.plantedDate) acc[key].planted.push(g.plantedDate)
      return acc
    }, {})
  )
    .map((ss) => ({
      key: ss.key,
      species: ss.species,
      size: ss.size,
      blocks: [...ss.blocks].sort((a, b) => (a.block ?? Infinity) - (b.block ?? Infinity)),
      readinessDate: ss.readiness.length ? ss.readiness.slice().sort()[0] : null,
      plantedDate: ss.planted.length ? ss.planted.slice().sort()[0] : null,
    }))
    .sort(
      (a, b) =>
        (a.species ?? '').localeCompare(b.species ?? '') || (a.size ?? Infinity) - (b.size ?? Infinity)
    )

  // The inventory line holding the open bay, if the inventory lists it ("Show in inventory").
  const selectedInvLine = selectedBayId
    ? speciesSizeGroups.find((ss) => ss.blocks.some((b) => b.plotIds.includes(selectedBayId))) ?? null
    : null
  const showBayInInventory = () => {
    if (!selectedInvLine || !selectedBayId) return
    setOrdersOpen(false)
    setInvOpen(true)
    setInvExpanded(new Set([selectedInvLine.key]))
    const id = selectedBayId
    setTimeout(() => document.querySelector(`[data-bay-row="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 300)
  }

  // Total count for a species+size rollup = sum across its per-block groups.
  const sizeGroupIds = (ss: { blocks: { plotIds: string[] }[] }) => ss.blocks.flatMap((b) => b.plotIds)
  const sizeGroupCount = (ss: { blocks: { plotIds: string[] }[] }) =>
    invCounts || countKnown(sizeGroupIds(ss))
      ? ss.blocks.reduce((sum, b) => sum + (groupCount(b) ?? 0), 0)
      : null

  // Average height / width / caliper for an inventory line, from the flight's plot size file. Shown only on a
  // flight that lists its species bays (inventory_bays, e.g. tree blocks) and only when a line has one.
  // A line over several plots averages them weighted by each plot's count.
  const sizeAvg = (ids: string[], field: 'height' | 'width' | 'caliper_in'): number | null => {
    let sum = 0
    let w = 0
    for (const id of ids) {
      const v = plotSizes?.plots[id]?.[field]
      if (v == null) continue
      const n = Math.max(1, plotCount(id))
      sum += v * n
      w += n
    }
    return w ? sum / w : null
  }
  const sizeUnit = plotSizes?.unit ?? 'in'
  const fmtInvHeight = (v: number | null) =>
    v == null ? null : sizeUnit === 'ft' ? `${v.toFixed(1)} ft` : `${Math.round(v)} ${sizeUnit}`
  const fmtInvCaliper = (v: number | null) => (v == null ? null : `${v.toFixed(2)} in`)
  const invIds = inventoryGroups.flatMap((g) => g.plotIds)
  const showInvHeight = !!rgbLayer?.inventoryBays && invIds.some((id) => plotSizes?.plots[id]?.height != null)
  const showInvCaliper = !!rgbLayer?.inventoryBays && invIds.some((id) => plotSizes?.plots[id]?.caliper_in != null)

  // Species lines and their columns show to whoever is sent the species boxes.
  const hasSpeciesLines = speciesLines.length > 0
  const showHeightCol = showInvHeight || hasSpeciesLines
  const showCaliperCol = showInvCaliper || speciesLines.some((l) => l.caliper != null)
  const healthCells = (ids: string[], small = false) =>
    (['stressed', 'sparse'] as const).map((k) => {
      const n = healthSum(ids, k)
      return (
        <td key={k} className={`px-3 text-right tabular-nums ${small ? 'py-1.5 text-xs' : 'py-2'}`}>
          {n ? (
            <span className="inline-flex items-center gap-1.5 text-gray-900">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: HEALTH_COLORS[k] }} />
              {n.toLocaleString()}
            </span>
          ) : small ? null : (
            <span className="text-gray-300">—</span>
          )}
        </td>
      )
    })
  const invLineCount = speciesSizeGroups.length + speciesLines.length
  // Health flags inside each box and drawn plot (viewer-removed dots excluded), for viewers who get the flags.
  const showHealthCols = hasSpeciesLines && !!healthRows
  const invColCount = (showHealthCols ? 2 : 0) + 6 + (showHeightCol ? 1 : 0) + (hasSpeciesLines ? 1 : 0) + (showCaliperCol ? 1 : 0)

  // Export the current location's species inventory (matches the drawer's columns).
  // "Count Source" travels with the number so a hand-entered figure is never
  // mistaken for one the survey measured once this leaves the app.
  const inventoryTable = () => {
    const headers = [
      'Species',
      'Size (gal)',
      'Count',
      'Count Source',
      ...(showHeightCol ? [`Avg Height (${sizeUnit})`] : []),
      ...(hasSpeciesLines ? ['Avg Width (in)'] : []),
      ...(showCaliperCol ? ['Avg Caliper (in)'] : []),
      'Block',
      'Planted Date',
      'Ready Date',
      ...(showHealthCols ? ['Stressed', 'Sparse'] : []),
      ...(hasSpeciesLines ? ['Species Name From'] : []),
    ]
    const rows: (string | number)[][] = inventoryGroups.map((g) => {
      const h = sizeAvg(g.plotIds, 'height')
      const wd = sizeAvg(g.plotIds, 'width')
      const c = sizeAvg(g.plotIds, 'caliper_in')
      return [
        g.species || '',
        g.size != null ? g.size : '',
        groupCount(g) ?? '',
        groupCount(g) == null ? '' : countSource(g.plotIds),
        ...(showHeightCol ? [h == null ? '' : sizeUnit === 'ft' ? Math.round(h * 10) / 10 : Math.round(h)] : []),
        ...(hasSpeciesLines ? [wd == null ? '' : Math.round(wd)] : []),
        ...(showCaliperCol ? [c == null ? '' : Math.round(c * 100) / 100] : []),
        g.block != null ? g.block : g.bay ? `Bay ${g.bay}` : '',
        g.plantedDate ? fmtReadiness(g.plantedDate) : '',
        g.readinessDate ? fmtReadiness(g.readinessDate) : '',
        ...(showHealthCols
          ? (['stressed', 'sparse'] as const).map((k) => healthSum(g.plotIds.map((id) => `plot:${id}`), k))
          : []),
        ...(hasSpeciesLines ? ['Plot on the map'] : []),
      ]
    })
    // One row per species box, marked so an unconfirmed name is never mistaken for the grower's own.
    for (const l of speciesLines) {
      for (const b of l.boxes) {
        const gal = b.can.startsWith('#') && containerName(b.can).endsWith('gallon')
        rows.push([
          b.common && b.common !== b.botanical ? `${b.botanical} (${b.common})` : b.botanical,
          b.botanical === 'No plant seen' ? '' : gal ? Number(b.can.slice(1)) : containerName(b.can),
          b.counted_plants,
          'detected',
          b.height_in == null ? '' : sizeUnit === 'ft' ? Math.round((b.height_in / 12) * 10) / 10 : Math.round(b.height_in),
          b.width_in == null ? '' : Math.round(b.width_in),
          ...(showCaliperCol ? [b.caliper_in ?? ''] : []),
          `${speciesBay(b)}, box ${b.label}`,
          '',
          '',
          ...(showHealthCols ? (['stressed', 'sparse'] as const).map((k) => healthSum([`box:${b.label}`], k)) : []),
          b.named_by
            ? `Named by ${b.named_by}`
            : speciesNamed(b)
              ? `Photos, unconfirmed (${b.confidence.toLowerCase()} confidence)`
              : 'Not named',
        ])
      }
    }
    return { headers, rows }
  }
  const saveFile = (blob: Blob, ext: string) => {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    const slug = (data.title || 'inventory').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
    a.download = `${slug || 'inventory'}-inventory.${ext}`
    a.click()
    URL.revokeObjectURL(url)
  }
  const exportInventoryCSV = () => {
    const cell = (v: unknown) => {
      const s = v == null ? '' : String(v)
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const { headers, rows } = inventoryTable()
    const csv = [headers, ...rows].map((r) => r.map(cell).join(',')).join('\n')
    saveFile(new Blob([csv], { type: 'text/csv' }), 'csv')
  }
  // A one-sheet .xlsx (Excel, Google Sheets, Numbers): numbers stay numbers, header row bold.
  const exportInventoryXLSX = async () => {
    const { headers, rows } = inventoryTable()
    const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const col = (i: number) => String.fromCharCode(65 + i)
    const xmlRow = (r: (string | number)[], n: number, bold = false) =>
      `<row r="${n}">${r
        .map((v, i) =>
          typeof v === 'number'
            ? `<c r="${col(i)}${n}"><v>${v}</v></c>`
            : `<c r="${col(i)}${n}" t="inlineStr"${bold ? ' s="1"' : ''}><is><t xml:space="preserve">${esc(v)}</t></is></c>`
        )
        .join('')}</row>`
    const sheet =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<cols><col min="1" max="1" width="48" customWidth="1"/><col min="2" max="7" width="14" customWidth="1"/></cols>' +
      `<sheetData>${[xmlRow(headers, 1, true), ...rows.map((r, i) => xmlRow(r, i + 2))].join('')}</sheetData></worksheet>`
    const zip = new JSZip()
    zip.file(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'
    )
    zip.file(
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
    )
    zip.file(
      'xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Inventory" sheetId="1" r:id="rId1"/></sheets></workbook>'
    )
    zip.file(
      'xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
    )
    zip.file(
      'xl/styles.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>'
    )
    zip.file('xl/worksheets/sheet1.xml', sheet)
    const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    saveFile(blob, 'xlsx')
  }

  // ---- Inventory → map: light up an expanded line's plots, and frame them on
  // demand (the "locate" button), padded so they clear the inventory drawer. ----
  const highlightPlotIds: string[] = []
  for (const ss of speciesSizeGroups) {
    if (invExpanded.has(ss.key)) for (const b of ss.blocks) for (const id of b.plotIds) highlightPlotIds.push(id)
  }
  const highlightKey = highlightPlotIds.slice().sort().join(',')

  const locatePlots = (plotIds: string[]) => {
    const map = mapRef.current
    if (!map) return
    const idset = new Set(plotIds)
    const pts: [number, number][] = []
    for (const plot of plots) {
      if (!idset.has(plot.id)) continue
      const ring = plot.boundary?.coordinates?.[0]
      if (ring) for (const [lng, lat] of ring) pts.push([lat, lng])
    }
    if (!pts.length) return
    const h = rootRef.current?.clientHeight ?? 0
    const drawerPx = invOpen ? Math.round(invFrac * h) : 0
    map.fitBounds(L.latLngBounds(pts), {
      paddingTopLeft: [28, 28],
      paddingBottomRight: [28, drawerPx + 28],
      maxZoom: 21,
    })
  }

  // Draw the highlight for whatever inventory lines are expanded.
  useEffect(() => {
    const layer = highlightLayerRef.current
    if (!layer) return
    layer.clearLayers()
    const idset = new Set(highlightPlotIds)
    if (idset.size === 0) return
    for (const plot of plots) {
      if (!idset.has(plot.id)) continue
      const ring = plot.boundary?.coordinates?.[0]
      if (!ring) continue
      const coords = ring.map(([lng, lat]) => [lat, lng] as [number, number])
      // White halo under a green line + soft fill, so it reads on any imagery.
      L.polygon(coords, { color: '#ffffff', weight: 6, opacity: 0.9, fill: false, interactive: false }).addTo(layer)
      L.polygon(coords, {
        color: '#15803d',
        weight: 2.5,
        opacity: 1,
        fillColor: '#22c55e',
        fillOpacity: 0.25,
        interactive: false,
      }).addTo(layer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightKey, plots])

  // ---- Walkthrough: drive the map for the current step ----
  // A block step frames the block and outlines it; an inventory step opens
  // the drawer and, for 'expand', opens the first line that has block rows and
  // flies to its first block — the same thing a click on that row does.
  useEffect(() => {
    const map = mapRef.current
    const layer = tourLayerRef.current
    if (!map || !layer) return
    layer.clearLayers()
    if (tourStep == null || !tour) return
    if (tourStep < 0) {
      setInvOpen(false)
      resetView()
      return
    }
    const step = tour.steps[tourStep]
    if (!step) return
    // A how-to step points at controls, and the results card sits over the map as it is:
    // both leave the drawer and camera where the viewer has them.
    // An info step with bounds frames that spot first (e.g. a bay the viewer is asked to click).
    if (step.kind === 'info' && step.bounds) {
      const b = step.bounds
      map.fitBounds([[b.south, b.west], [b.north, b.east]], { padding: [60, 60], maxZoom: 21 })
      return
    }
    if (step.kind === 'info' || step.kind === 'summary') return
    if (step.kind === 'block') {
      setInvOpen(false)
      setShowPoints(true)
      const ring = step.polygon?.coordinates?.[0]
      if (ring) {
        const coords = ring.map(([lng, lat]) => [lat, lng] as [number, number])
        L.polygon(coords, { pane: 'tour', color: '#ffffff', weight: 7, opacity: 0.9, fill: false, interactive: false }).addTo(layer)
        L.polygon(coords, { pane: 'tour', color: '#f59e0b', weight: 3, opacity: 1, fill: false, interactive: false }).addTo(layer)
      }
      const b = step.bounds
      if (b) {
        // Pad the top so the card doesn't cover the block.
        map.fitBounds([[b.south, b.west], [b.north, b.east]], {
          paddingTopLeft: [40, 220],
          paddingBottomRight: [40, 40],
          maxZoom: 21,
        })
      }
      return
    }
    // inventory steps. A step that points at the Inventory button waits for the
    // viewer to open the drawer themselves instead of opening it for them.
    const pointsAtInvButton = step.point?.some((p) => p.target === 'inventory-button')
    if (pointsAtInvButton) {
      setInvOpen(false)
      return
    }
    setInvOpen(true)
    setInvFrac(0.5)
    if (step.action === 'open') {
      setInvExpanded(new Set())
      resetView()
    } else if (step.action === 'expand') {
      // Prefer the line holding the block the step names; else any line with blocks.
      const wanted = step.block
      const line =
        (wanted != null && speciesSizeGroups.find((ss) => ss.blocks.some((g) => g.block === wanted))) ||
        speciesSizeGroups.find((ss) => ss.blocks.some((g) => g.block != null)) ||
        speciesSizeGroups[0]
      if (line) {
        setInvExpanded(new Set([line.key]))
        const first =
          (wanted != null && line.blocks.find((g) => g.block === wanted)) ||
          line.blocks.find((g) => g.block != null) ||
          line.blocks[0]
        // With a pointer on the block row, the viewer's own click does the flying.
        if (first && !step.point?.length) locatePlots(first.plotIds)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tourStep, tour])

  const allLoading = data.layers.length > 0 && Object.keys(ready).length < data.layers.filter((l) => l.tilesUrl).length

  // One line of the Layers panel: a single checkbox, the layer's name, a short note under it, and an action.
  const showPhoto = () => setVisible((p) => ({ ...p, rgb: true }))
  const layerRow = (o: {
    title: string
    checked: boolean
    onChange: (on: boolean) => void
    note?: ReactNode
    action?: ReactNode
    tip?: string
    tour?: string
  }) => (
    <div className="flex items-start gap-2 rounded px-2 py-2 hover:bg-gray-50">
      <label className="flex items-start gap-2.5 cursor-pointer flex-1 min-w-0" title={o.tip}>
        <input
          type="checkbox"
          checked={o.checked}
          onChange={(e) => o.onChange(e.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 accent-[#144733]"
          data-tour={o.tour}
        />
        <span className="min-w-0">
          <span className="block text-sm font-semibold leading-5 text-gray-900">{o.title}</span>
          {o.note && <span className="block pt-0.5 text-xs text-gray-600">{o.note}</span>}
        </span>
      </label>
      {o.action}
    </div>
  )

  return (
    <div ref={rootRef} className="relative h-full w-full">
      <style>{`
        .plnt-plot-label { background: transparent; border: none; box-shadow: none; padding: 0; margin: 0; overflow: visible; pointer-events: none; }
        .plnt-plot-label::before { display: none; }
        .plnt-label-inner { display: inline-block; white-space: nowrap; transform-origin: center center; color: #fff; font-weight: 700; line-height: 1; text-shadow: 0 1px 2px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.85); pointer-events: none; }
        /* A clicked shape takes focus, and the browser rings its north-up bounding box rather than its outline. */
        .leaflet-container path.leaflet-interactive:focus { outline: none; }
        .plnt-species-label { background: rgba(0, 0, 0, 0.6); border: none; box-shadow: none; color: #fff; font-size: 11px; font-weight: 600; padding: 0 4px; pointer-events: none; }
        .plnt-target { background: transparent; border: none; }
        .plnt-target-pin { display: flex; align-items: center; justify-content: center; border-radius: 9999px;
          background: var(--c); color: #fff; font-weight: 800; line-height: 1; cursor: pointer;
          box-shadow: 0 0 0 3px #fff, 0 2px 6px rgba(0,0,0,0.45); transition: box-shadow .15s, opacity .15s; }
        .plnt-target-pin.is-active { box-shadow: 0 0 0 3px #fff, 0 0 0 7px rgba(37,99,235,.85), 0 3px 10px rgba(0,0,0,.5); }
        /* Verified: solid and slightly lifted. Unmeasured: hollow, so a reviewer's
           eye lands on the plants that actually carry a height. */
        .plnt-target-pin.is-verified { box-shadow: 0 0 0 3px #fff, 0 2px 8px rgba(0,0,0,.5); }
        .plnt-target-pin.is-todo { background: rgba(255,255,255,.9); color: #4b5563;
          box-shadow: 0 0 0 2px var(--c), 0 1px 4px rgba(0,0,0,.35); font-weight: 700; }
        .plnt-target-code { margin-top: 3px; text-align: center; white-space: nowrap; color: #fff;
          font-size: 10px; font-weight: 700; letter-spacing: .02em; pointer-events: none;
          text-shadow: 0 1px 2px rgba(0,0,0,.95), 0 0 2px rgba(0,0,0,.9); }
        /* The measured height, read straight off the map. */
        .plnt-target-value { margin: 4px auto 0; display: table; white-space: nowrap;
          padding: 2px 6px; border-radius: 9999px; background: #15803d; color: #fff;
          font-size: 11px; font-weight: 800; letter-spacing: .01em; pointer-events: none;
          box-shadow: 0 0 0 1.5px #fff, 0 1px 4px rgba(0,0,0,.45); }
      `}</style>
      <div ref={mapContainerRef} className="h-full w-full" />

      {/* Drawing instructions — stays in the corner; the Draw button lives in the panel */}
      {isDrawing && !draft && (
        <div className="absolute bottom-3 left-14 z-[1000] flex items-center gap-2" data-tour="drawing-hint">
          <div className="rounded-md bg-white shadow px-3 py-2 text-xs text-gray-700">
            <span className="font-medium text-green-600">Drawing</span> — click to add points, then click the first
            point (or double-click) to finish
          </div>
          <button
            onClick={cancelDrawing}
            className="rounded-md bg-white shadow px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Species autocomplete options (nursery availability list) */}
      <datalist id="plnt-species">
        {speciesOptions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>

      {/* Tag form — shown after a polygon is drawn (draft) or when editing a plot.
          z above the inventory drawer so row-edits surface over it. */}
      {(draft || editing) && (
        <div className="absolute inset-0 z-[1200] flex items-center justify-center bg-black/20 p-4">
          <div className="w-full max-w-xs rounded-lg bg-white shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-100">
              <span className="text-sm font-semibold text-gray-900">{editing ? 'Edit plot' : 'Tag this plot'}</span>
              <button onClick={discardDraft} className="text-gray-400 hover:text-gray-700" aria-label="Close">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-xs text-gray-500">
                Area:{' '}
                <span className="font-medium text-gray-700">
                  {((draft ? draft.areaAcres : editing?.areaAcres) ?? 0).toFixed(2)} acres
                </span>
              </p>
              {drawMode === 'block' && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">
                      {ANNOT_META.block.hint} <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="number"
                      inputMode="numeric"
                      value={form.block}
                      onChange={(e) => setForm((f) => ({ ...f, block: e.target.value }))}
                      placeholder="e.g. 12"
                      className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">
                      {ANNOT_META.size.hint} <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="number"
                      inputMode="decimal"
                      value={form.size}
                      onChange={(e) => setForm((f) => ({ ...f, size: e.target.value }))}
                      placeholder="e.g. 5"
                      className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                    />
                  </div>
                </>
              )}
              {drawMode === 'species' && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Species</label>
                    <input
                      type="text"
                      list="plnt-species"
                      autoComplete="off"
                      value={form.species}
                      onChange={(e) => setForm((f) => ({ ...f, species: e.target.value }))}
                      placeholder="Start typing… e.g. Acer rubrum"
                      className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Bay / bed</label>
                      <input
                        type="text"
                        value={form.bay}
                        onChange={(e) => setForm((f) => ({ ...f, bay: e.target.value }))}
                        placeholder="e.g. L-8"
                        data-tour="species-bay"
                        className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Pot size (gal)</label>
                      <input
                        type="number"
                        inputMode="decimal"
                        min={0}
                        value={form.size}
                        onChange={(e) => setForm((f) => ({ ...f, size: e.target.value }))}
                        placeholder="e.g. 3"
                        className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Planted date</label>
                      <input
                        type="date"
                        value={form.plantedDate}
                        onChange={(e) => setForm((f) => ({ ...f, plantedDate: e.target.value }))}
                        className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Ready date</label>
                      <input
                        type="date"
                        value={form.readinessDate}
                        onChange={(e) => setForm((f) => ({ ...f, readinessDate: e.target.value }))}
                        className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">
                      Count <span className="font-normal text-gray-400">(optional)</span>
                    </label>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      step={1}
                      value={form.manualCount}
                      onChange={(e) => setForm((f) => ({ ...f, manualCount: e.target.value }))}
                      placeholder="Counted from imagery"
                      className="w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                    />
                    <p className="mt-1 text-[11px] leading-snug text-gray-500">
                      Leave blank to count this plot from the imagery. Enter a number to override it.
                    </p>
                  </div>
                </>
              )}
              {saveError && <p className="text-xs text-red-600">{saveError}</p>}
            </div>
            <div className="flex gap-2 px-4 py-3 border-t border-gray-100">
              <button
                onClick={discardDraft}
                className="flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={editing ? updatePlot : savePlot}
                data-tour="tag-save"
                disabled={saving}
                className="flex-1 rounded-md bg-green-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-60 flex items-center justify-center gap-1.5"
              >
                {saving ? (
                  'Saving…'
                ) : (
                  <>
                    <Check className="h-4 w-4" />
                    Save
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {showCount && (
        <div className="absolute top-3 left-14 z-[1000] rounded-lg bg-[#0f2e1d]/95 text-white shadow-lg px-3 py-2 flex items-center gap-2">
          <Leaf className="h-4 w-4 text-green-300 shrink-0" />
          <span className="text-sm font-semibold tabular-nums">{effectiveCount.toLocaleString()}</span>
          <span className="text-xs text-green-200/80">plants counted</span>
          {hasEdits && isEditor && (
            <span
              className="text-[10px] text-amber-300 border-l border-white/20 pl-2"
              title={`Adjusted by a viewer: ${addCount} added, ${removeCount} removed`}
            >
              edited
            </span>
          )}
          {dotsHidden && (
            <button
              onClick={() => mapRef.current?.zoomIn(2)}
              className="text-[11px] text-green-100 border-l border-white/20 pl-2 hover:text-white"
              title="Plant dots appear once single plants are visible"
            >
              Zoom in to see each plant
            </button>
          )}
        </div>
      )}

      {/* Area erase — confirm before a shape's worth of plants disappears. */}
      {areaSel && (
        <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-[1200] w-[min(20rem,calc(100%-1.5rem))] rounded-lg bg-white shadow-xl border border-gray-200 px-4 py-3">
          <p className="text-sm font-semibold text-gray-900">
            Remove {(areaSel.detected.length + areaSel.addIds.length).toLocaleString()} plant
            {areaSel.detected.length + areaSel.addIds.length === 1 ? '' : 's'}?
          </p>
          <p className="mt-0.5 text-xs text-gray-500">
            Everything inside the selected area. You can undo with Reset in the Layers panel.
          </p>
          {eraseError && <p className="mt-1 text-xs text-red-600">{eraseError}</p>}
          <div className="mt-2.5 flex gap-2">
            <button
              onClick={cancelAreaSel}
              disabled={erasing}
              className="flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-60"
            >
              Cancel
            </button>
            <button
              onClick={confirmAreaErase}
              disabled={erasing}
              className="flex-1 rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-60 flex items-center justify-center gap-1.5"
            >
              {erasing ? (
                'Removing…'
              ) : (
                <>
                  <Trash2 className="h-4 w-4" />
                  Remove
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {allLoading && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[1000] bg-white/90 rounded-full px-4 py-1.5 text-sm text-gray-700 shadow">
          Loading layers…
        </div>
      )}

      {/* Walkthrough pointer tabs on the controls to click */}
      {tour && tourStep != null && tourStep >= 0 && tour.steps[tourStep]?.point?.length ? (
        <TourPointers points={tour.steps[tourStep].point!} root={rootRef.current} />
      ) : null}

      {/* Guided walkthrough card */}
      {tour && tourStep != null && tourStep >= 0 && (tour.mode === 'pills' || tour.steps[tourStep]?.card === false) && (
        <TourChip step={tourStep} total={tour.steps.length} onClose={closeTour} />
      )}
      {tour && tour.mode !== 'pills' && tourStep != null && !(tourStep >= 0 && tour.steps[tourStep]?.card === false) && (
        <ShareWalkthrough
          tour={tour}
          step={tourStep}
          onStep={setTourStep}
          onClose={closeTour}
          onVerify={sendTourCheck}
          dock={draft || editing ? 'left' : 'center'}
          viewerEmail={viewerEmail}
        />
      )}

      {/* Layer controls — collapsible */}
      <div className="absolute top-3 right-3 z-[1000]">
        {panelOpen ? (
          <div className="w-64 rounded-lg bg-white shadow-lg overflow-hidden">
            <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100">
              <span className="text-sm font-semibold text-gray-900">Layers</span>
              {tour && tourStep == null && (
                <button
                  onClick={startTour}
                  className="ml-auto mr-2 inline-flex items-center gap-1 rounded bg-[#0f2e1d] px-2 py-0.5 text-[11px] font-medium text-white hover:bg-[#143d27]"
                  title="Replay the guided walkthrough"
                >
                  <Footprints className="h-3 w-3" />
                  Walkthrough
                </button>
              )}
              <button
                onClick={() => setPanelOpen(false)}
                className="text-gray-400 hover:text-gray-700"
                title="Hide layers"
                aria-label="Hide layers"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-1.5 max-h-[60vh] overflow-y-auto">
              {data.layers.map((layer) => (
                <Fragment key={layer.type}>
                  {layerRow({
                    title: LAYER_META[layer.type].label,
                    checked: !!visible[layer.type],
                    onChange: (on) => setVisible((p) => ({ ...p, [layer.type]: on })),
                    // The ramp tells the index layers apart; the photo needs no swatch.
                    note: LAYER_META[layer.type].ramp && (
                      <span className="block h-1.5 w-16 rounded-full" style={swatchStyle(layer.type)} />
                    ),
                  })}
                  {error[layer.type] && <p className="text-xs text-red-600 pl-8 pb-1">Could not load this layer.</p>}
                </Fragment>
              ))}

              {/* What is drawn over the photo: one line and one checkbox each. Turning one on brings the photo back. */}
              {rgbLayer?.pointsUrl && (
                <div>
                  {layerRow({
                    title: 'Plant count',
                    checked: rgbOn && showPoints,
                    onChange: (on) => {
                      setShowPoints(on)
                      if (on) showPhoto()
                    },
                    note: (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-full bg-[#22c55e]" />
                        {effectiveCount.toLocaleString()} plants{pointsLoading && ', loading…'}
                      </span>
                    ),
                  })}
                  {canEditCount && rgbOn && showPoints && (
                    <div className="pl-8 pr-2 pb-1.5">
                      <button
                        onClick={() => (editingCount ? stopEditCount() : startEditCount())}
                        data-tour="add-remove"
                        className={`w-full flex items-center justify-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium border transition-colors ${
                          editingCount
                            ? 'bg-amber-500 text-white border-amber-500 hover:bg-amber-600'
                            : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                        }`}
                      >
                        {editingCount ? <Check className="h-3 w-3" /> : <Pencil className="h-3 w-3" />}
                        {editingCount ? 'Done' : 'Add / remove plants'}
                      </button>
                      {editingCount && (
                        <>
                          {/* Tool picker: one plant at a time, or many inside a shape. */}
                          <div className="mt-1.5 grid grid-cols-3 gap-1">
                            {ERASE_TOOLS.map((t) => {
                              const active = eraseTool === t.key
                              return (
                                <button
                                  key={t.label}
                                  onClick={() => {
                                    cancelAreaSel()
                                    setEraseTool(t.key)
                                  }}
                                  title={t.title}
                                  className={`flex flex-col items-center gap-0.5 rounded-md border px-1 py-1 text-[10px] font-medium transition-colors ${
                                    active
                                      ? 'border-amber-500 bg-amber-50 text-amber-700'
                                      : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
                                  }`}
                                >
                                  <t.Icon className="h-3.5 w-3.5" />
                                  {t.label}
                                </button>
                              )
                            })}
                          </div>
                          <p className="mt-1 text-[10px] leading-snug text-gray-500">
                            {eraseTool === null && (
                              <>
                                Click the map to <span className="font-medium text-amber-600">add</span> a plant;
                                click a dot to <span className="font-medium text-red-600">remove</span> it.
                              </>
                            )}
                            {eraseTool === 'rect' && (
                              <>
                                Drag a box over the plants to{' '}
                                <span className="font-medium text-red-600">remove</span> them all at once.
                              </>
                            )}
                            {eraseTool === 'lasso' && (
                              <>
                                Click around the area, then click the first point (or double-click) to close it and{' '}
                                <span className="font-medium text-red-600">remove</span> everything inside.
                              </>
                            )}
                            {(savingPoint || pendingSaves > 0) && <span className="text-gray-400"> · saving…</span>}
                          </p>
                          {eraseTool === 'lasso' && lassoVerts > 0 && (
                            <div className="mt-1 flex gap-1">
                              <button
                                onClick={() => finishLassoRef.current()}
                                disabled={lassoVerts < 3}
                                className="flex-1 rounded-md bg-gray-900 px-2 py-1 text-[10px] font-medium text-white hover:bg-black disabled:opacity-40"
                              >
                                Finish shape
                              </button>
                              <button
                                onClick={clearEraseGeometry}
                                className="flex-1 rounded-md border border-gray-300 px-2 py-1 text-[10px] text-gray-600 hover:bg-gray-50"
                              >
                                Clear
                              </button>
                            </div>
                          )}
                          {eraseError && <p className="mt-1 text-[10px] text-red-600">{eraseError}</p>}
                        </>
                      )}
                      {hasEdits && (
                        <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-gray-500">
                          <span className="truncate">
                            {addCount > 0 && `+${addCount} added`}
                            {addCount > 0 && removeCount > 0 && ' · '}
                            {removeCount > 0 && `−${removeCount} removed`}
                          </span>
                          {/* Reset clears everyone's edits on this flight, so it stays with staff. */}
                          {data.viewerIsStaff && (
                            <button
                              onClick={resetPointEdits}
                              disabled={savingPoint}
                              className="shrink-0 text-gray-400 underline hover:text-red-600 disabled:opacity-50"
                            >
                              Reset
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {rgbLayer?.healthUrl &&
                layerRow({
                  title: 'Plant health',
                  checked: rgbOn && showHealth,
                  onChange: (on) => {
                    setShowHealth(on)
                    if (on) showPhoto()
                  },
                  note: healthCounts && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full bg-[#ef4444]" />
                      {healthCounts.stressed.toLocaleString()} stressed
                      <span className="ml-1 h-2 w-2 rounded-full bg-[#f97316]" />
                      {healthCounts.sparse.toLocaleString()} sparse
                    </span>
                  ),
                })}

              {/* One species switch: the species map when this flight has one, and any species plots people drew. */}
              {layerRow({
                title: speciesBoxes ? 'Species map' : ANNOT_META.species.label,
                tour: 'species-toggle',
                tip: speciesBoxes
                  ? 'Named from the photos, not confirmed on the ground. Click a box for its details.'
                  : undefined,
                checked: speciesBoxes ? rgbOn && showSpeciesBoxes : annot.species,
                onChange: (on) => {
                  setAnnot((p) => ({ ...p, species: on }))
                  if (speciesBoxes) {
                    setShowSpeciesBoxes(on)
                    if (on) showPhoto()
                  }
                },
                note: speciesBoxes && (
                  <>
                    {speciesBoxes.features.filter((f) => speciesNamed(f.properties)).length} of {speciesBoxes.features.length}{' '}
                    areas named
                    {data.viewerIsStaff && !rgbLayer?.speciesBoxesShared && ', PLNT staff only'}
                  </>
                ),
                action: (
                  <>
                    {annot.species &&
                      !draft &&
                      (isDrawing ? (
                        drawMode === 'species' && (
                          <span className="text-[11px] font-medium text-green-600 shrink-0">Drawing…</span>
                        )
                      ) : (
                        <button
                          onClick={() => startDrawing('species')}
                          data-tour="draw-species"
                          className="flex items-center gap-1 rounded bg-green-600 text-white px-2 py-0.5 text-[11px] font-medium hover:bg-green-700 shrink-0"
                          title="Draw a species plot"
                        >
                          <Pencil className="h-3 w-3" />
                          Draw
                        </button>
                      ))}
                  </>
                ),
              })}

              {/* Block row, with its own Draw button. Size is grouped beneath and
                  is captured together with block when you draw a block plot. */}
              <div>
                {layerRow({
                  title: ANNOT_META.block.label,
                  tour: 'block-toggle',
                  checked: annot.block,
                  onChange: (on) => setAnnot((p) => ({ ...p, block: on })),
                  action: (
                    <>
                      {annot.block &&
                        !draft &&
                        (isDrawing ? (
                          drawMode === 'block' && (
                            <span className="text-[11px] font-medium text-green-600 shrink-0">Drawing…</span>
                          )
                        ) : (
                          <button
                            onClick={() => startDrawing('block')}
                            data-tour="draw-block"
                            className="flex items-center gap-1 rounded bg-green-600 text-white px-2 py-0.5 text-[11px] font-medium hover:bg-green-700 shrink-0"
                            title="Draw a block plot"
                          >
                            <Pencil className="h-3 w-3" />
                            Draw
                          </button>
                        ))}
                    </>
                  ),
                })}
                <label className="flex items-center gap-2 cursor-pointer rounded p-1.5 pl-8 hover:bg-gray-50">
                  <input
                    type="checkbox"
                    checked={annot.size}
                    onChange={(e) => setAnnot((p) => ({ ...p, size: e.target.checked }))}
                    className="rounded border-gray-300"
                  />
                  <span className="text-xs text-gray-600 flex-1">{ANNOT_META.size.label}</span>
                </label>
                {/* Published bays ride on the Block layer. The reviewer view colours
                    them by how each one was counted; the client sees one colour. */}
                {showMethodNotes && plots.some((p) => p.bayRef) && annot.block && (
                  <>
                    <label
                      className="flex items-center gap-2 cursor-pointer rounded p-1.5 pl-8 hover:bg-gray-50"
                      title="Colour each bay by how it was counted"
                    >
                      <input
                        type="checkbox"
                        checked={reviewer}
                        onChange={(e) => setReviewer(e.target.checked)}
                        className="rounded border-gray-300"
                      />
                      <Eye className="h-3.5 w-3.5 text-gray-500" />
                      <span className="text-xs text-gray-600 flex-1">Reviewer view</span>
                    </label>
                    {reviewer && (
                      <div className="flex flex-col gap-0.5 pl-9 pb-1 text-[11px] text-gray-600">
                        {Object.entries(CONFIDENCE_META).map(([k, m]) => (
                          <div key={k} className="flex items-center gap-1.5">
                            <span className="inline-block h-2.5 w-2.5 rounded-sm shrink-0" style={{ backgroundColor: m.color }} />
                            {m.label}
                            {showMethodNotes ? `: ${m.note}` : ''}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
                {!anyAnnot && (
                  <p className="px-1.5 pt-0.5 text-[11px] text-gray-400">Turn on Block or Species to draw.</p>
                )}
              </div>

              {/* Field check — the named specimens to walk to on this flight */}
              {fieldLayer && targets.length > 0 && (
                <div className="mt-1 pt-1.5 border-t border-gray-100">
                  <p className="px-1.5 pb-1 text-[11px] font-medium uppercase tracking-wide text-gray-400">
                    Field check
                  </p>
                  <label className="flex items-center gap-2 cursor-pointer rounded p-1.5 hover:bg-gray-50">
                    <input
                      type="checkbox"
                      checked={showTargets}
                      onChange={(e) => setShowTargets(e.target.checked)}
                      className="rounded border-gray-300"
                    />
                    <Flag className="h-3 w-3 text-[#2E7D32] shrink-0" />
                    <span className="text-sm text-gray-800 flex-1 truncate">
                      {fieldLayer.fieldTargetsLabel || 'Field targets'}
                    </span>
                  </label>
                  <div className="pl-6 pr-1.5 pb-1">
                    <button
                      onClick={() => {
                        setShowTargets(true)
                        setInvOpen(false)
                        setFieldOpen(true)
                      }}
                      className="w-full flex items-center justify-center gap-1.5 rounded-md bg-[#0f2e1d] px-2 py-1 text-xs font-medium text-white hover:bg-[#143d27]"
                    >
                      <Navigation className="h-3 w-3" />
                      Open field mode
                    </button>
                    <p className="pt-1 text-[10px] text-gray-500 tabular-nums">
                      {doneCount} of {targets.length} measured
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : (
          <button
            onClick={() => setPanelOpen(true)}
            data-tour="layers-button"
            className="rounded-lg bg-white shadow-lg px-3 py-2 flex items-center gap-2 text-sm text-gray-900 hover:shadow-md"
            title="Show layers"
            aria-label="Show layers"
          >
            <Layers className="h-4 w-4" />
            Layers
          </button>
        )}
      </div>

      {/* Reset view — above the Leaflet scale bar */}
      <button
        onClick={resetView}
        className="absolute bottom-9 left-3 z-[1000] rounded-md bg-white shadow p-1.5 text-gray-700 hover:text-gray-900 hover:shadow-md"
        title="Reset view to survey extent"
        aria-label="Reset view to survey extent"
      >
        <Maximize2 className="h-4 w-4" />
      </button>

      {/* Bottom-center legend + interactive range slider per visible ramp layer.
          Raised to clear the centered Inventory pill when both are present. */}
      <div className="absolute bottom-16 left-1/2 -translate-x-1/2 z-[1000] flex flex-col items-center gap-2 max-w-[90vw]">
        {data.layers.map((layer) => {
          const meta = LAYER_META[layer.type]
          if (!meta.ramp || !visible[layer.type]) return null
          const baked = bakedRange(layer)
          const current = customRange[layer.type] ?? baked
          const isCustom = !!customRange[layer.type]
          const canLiveRecolor = !!layer.url // need an archived COG to recolor

          return (
            <div key={layer.type} className="rounded-lg bg-white/95 backdrop-blur-sm shadow px-3 py-2 w-[280px]">
              <div className="flex items-center justify-between mb-1">
                <span className="text-[10px] uppercase tracking-wide text-gray-500">{meta.label}</span>
                <div className="flex items-center gap-1">
                  {cogLoading[layer.type] && <span className="text-[10px] text-gray-400">recoloring…</span>}
                  {isCustom && (
                    <button
                      onClick={() => setCustomRange((p) => ({ ...p, [layer.type]: null }))}
                      className="text-gray-400 hover:text-gray-700"
                      title="Reset to default range"
                      aria-label="Reset to default range"
                    >
                      <RotateCcw className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-[11px] text-gray-700 tabular-nums w-12 text-right">{fmtValue(layer, current.min)}</span>
                <div className="h-2 flex-1 rounded ring-1 ring-black/5" style={{ background: rampToGradient(meta.ramp) }} />
                <span className="text-[11px] text-gray-700 tabular-nums w-12">{fmtValue(layer, current.max)}</span>
              </div>

              {canLiveRecolor ? (
                <div className="pt-2 px-1">
                  {layer.type === 'ndvi' || layer.type === 'ndre' ? (
                    <Slider
                      min={-1}
                      max={1}
                      step={0.05}
                      minStepsBetweenThumbs={1}
                      value={[current.min, current.max]}
                      onValueChange={([min, max]) =>
                        setCustomRange((p) => ({ ...p, [layer.type]: { min, max } }))
                      }
                    />
                  ) : (
                    <Slider
                      min={0.5}
                      max={5}
                      step={0.25}
                      value={[current.max]}
                      onValueChange={([max]) =>
                        setCustomRange((p) => ({ ...p, [layer.type]: { min: 0, max } }))
                      }
                    />
                  )}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      {/* Field mode heads-up — the one thing you look at while walking:
          which plant, how far, which way. Sits below the count/Layers chrome. */}
      {activeTarget && (
        <div className="absolute top-14 left-1/2 -translate-x-1/2 z-[1150] w-[min(23rem,calc(100%-1.5rem))] rounded-xl bg-[#0f2e1d]/95 text-white shadow-xl backdrop-blur-sm px-3 py-2.5">
          <div className="flex items-center gap-3">
            {activeBearing != null ? (
              <Navigation
                className="h-8 w-8 shrink-0 text-green-300"
                style={{ transform: `rotate(${activeBearing}deg)` }}
                aria-label={`Bearing ${Math.round(((activeBearing % 360) + 360) % 360)} degrees`}
              />
            ) : (
              <Flag className="h-7 w-7 shrink-0 text-green-300" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="text-base font-bold leading-tight truncate">{activeTarget.code}</span>
                <span className="text-[11px] text-green-200/70 font-mono truncate">{activeTarget.id}</span>
              </div>
              {activeDistance != null ? (
                <div className="text-sm text-green-100">
                  <span className="text-xl font-bold tabular-nums">{fmtDistance(activeDistance)}</span>
                  <span className="text-green-200/80"> · head {compassPoint(activeBearing ?? 0)}</span>
                </div>
              ) : (
                <div className="text-xs text-green-200/80">
                  {tracking ? 'Waiting for a GPS fix…' : 'Turn on “Locate me” for live distance'}
                </div>
              )}
              <div className="text-[11px] text-green-200/70">
                Est. {fmtHeight(activeTarget)}
                {activeTarget.block != null && ` · Block ${activeTarget.block}`}
              </div>
            </div>
            <button
              onClick={() => setActiveTargetId(null)}
              className="shrink-0 text-green-200/60 hover:text-white p-1"
              title="Stop navigating to this plant"
              aria-label="Stop navigating"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          {gps && gps.accuracy > GOOD_FIX_M && (
            <p className="mt-1.5 text-[10px] text-amber-300">
              GPS accurate to about {fmtDistance(gps.accuracy)} — close in with the imagery for the last few steps.
            </p>
          )}

          {/* What you actually measured. Big targets — this gets tapped with
              one hand while the other holds a height pole. */}
          <div className="mt-2 flex items-stretch gap-1.5">
            <div className="flex-1 flex items-center rounded-lg bg-white/10 border border-white/20 focus-within:border-green-400 overflow-hidden">
              <input
                type="number"
                inputMode="decimal"
                step="0.1"
                min="0"
                value={draftHeight}
                onChange={(e) => setDraftHeight(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void saveAndAdvance()}
                placeholder="Actual height"
                aria-label={`Measured height in ${unit === 'ft' ? 'feet' : 'metres'}`}
                className="w-full bg-transparent px-3 py-2 text-lg font-semibold text-white placeholder:text-green-200/50 placeholder:text-sm placeholder:font-normal focus:outline-none"
              />
              <div className="flex shrink-0 pr-1">
                {(['ft', 'm'] as HeightUnit[]).map((u) => (
                  <button
                    key={u}
                    onClick={() => changeUnit(u)}
                    className={`px-2 py-1 text-xs font-semibold rounded ${
                      unit === u ? 'bg-green-500 text-[#0f2e1d]' : 'text-green-200/70 hover:text-white'
                    }`}
                  >
                    {u}
                  </button>
                ))}
              </div>
            </div>
            <button
              onClick={() => void saveAndAdvance()}
              disabled={savingMeasurement}
              className="shrink-0 flex items-center justify-center gap-1.5 rounded-lg bg-green-500 px-3 text-sm font-semibold text-[#0f2e1d] hover:bg-green-400 disabled:opacity-60"
            >
              <Check className="h-4 w-4" />
              {savingMeasurement ? 'Saving…' : 'Save · next'}
            </button>
          </div>
          <input
            type="text"
            value={draftNotes}
            onChange={(e) => setDraftNotes(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void saveAndAdvance()}
            placeholder="Note (optional) — e.g. leader broken, wrong plant"
            className="mt-1.5 w-full rounded-lg bg-white/10 border border-white/20 px-3 py-1.5 text-xs text-white placeholder:text-green-200/50 focus:outline-none focus:border-green-400"
          />

          {activeMeasurement && (
            <div className="mt-1.5 flex items-center gap-2 text-[11px]">
              <span className="text-green-300">
                Saved
                {activeMeasurement.heightM != null && ` ${fmtInUnit(activeMeasurement.heightM, unit)}`}
                {activeMeasurement.heightM != null &&
                  activeTarget.heightM != null &&
                  ` · ${fmtDelta(activeMeasurement.heightM - activeTarget.heightM, unit)} vs estimate`}
                {activeMeasurement.pending && ' · not synced yet'}
              </span>
              <button
                onClick={() => {
                  void clearMeasurement(activeTarget.id)
                  setDraftHeight('')
                  setDraftNotes('')
                }}
                className="ml-auto text-green-200/60 underline hover:text-white"
              >
                Clear
              </button>
            </div>
          )}
          {measureError && <p className="mt-1.5 text-[11px] text-amber-300">{measureError}</p>}
          <button
            onClick={advance}
            className="mt-1.5 w-full text-[11px] text-green-200/60 hover:text-white"
          >
            Skip to next plant
          </button>
        </div>
      )}

      {/* Field mode — collapsed trigger (bottom-right) */}
      {fieldLayer && targets.length > 0 && !fieldOpen && (
        <button
          onClick={() => {
            setShowTargets(true)
            setInvOpen(false)
            setFieldOpen(true)
          }}
          className="absolute bottom-14 right-3 z-[1100] flex items-center gap-1.5 rounded-md bg-[#0f2e1d] text-white shadow-lg px-3 py-2 text-sm font-medium hover:bg-[#143d27]"
          title="Field mode — navigate to the check plants"
        >
          <Flag className="h-4 w-4" />
          Field
          <span className="text-green-300 tabular-nums">
            ({doneCount}/{targets.length})
          </span>
          <ChevronUp className="h-4 w-4" />
        </button>
      )}

      {/* Field mode — target list, nearest first, with live distances */}
      {fieldLayer && fieldOpen && (
        <div
          className="absolute inset-x-0 bottom-0 z-[1150] flex flex-col bg-white shadow-[0_-4px_20px_rgba(0,0,0,0.15)] rounded-t-xl overflow-hidden"
          style={{ height: fieldFull ? '100%' : '52%' }}
        >
          <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-100">
            <Flag className="h-4 w-4 text-[#0f2e1d] shrink-0" />
            <span className="text-sm font-semibold text-gray-900 truncate">
              {fieldLayer.fieldTargetsLabel || 'Field targets'}
            </span>
            <span className="text-xs text-gray-400 tabular-nums shrink-0">
              {doneCount}/{targets.length} done
            </span>
            {unsyncedCount > 0 && (
              <span className="text-[10px] font-medium text-amber-600 shrink-0">{unsyncedCount} unsynced</span>
            )}
            <div className="ml-auto flex items-center gap-1 shrink-0">
              <button
                onClick={exportMeasurementsCSV}
                disabled={doneCount === 0}
                className="text-gray-400 hover:text-gray-700 p-1 disabled:opacity-40"
                title="Download measurements CSV"
                aria-label="Download measurements as CSV"
              >
                <Download className="h-4 w-4" />
              </button>
              <button
                onClick={() => setFieldFull((f) => !f)}
                className="text-gray-400 hover:text-gray-700 p-1"
                title={fieldFull ? 'Split with map' : 'Full screen'}
                aria-label={fieldFull ? 'Split with map' : 'Full screen'}
              >
                {fieldFull ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
              <button
                onClick={() => setFieldOpen(false)}
                className="text-gray-400 hover:text-gray-700 p-1"
                title="Hide field list"
                aria-label="Hide field list"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Readings that haven't reached the share, and why. Stays put until
              they land — losing a morning's measurements to a quiet failure is
              the worst thing this feature could do. */}
          {unsyncedCount > 0 && (
            <div className="px-3 py-2 bg-amber-50 border-b border-amber-100 text-[11px] leading-snug text-amber-800">
              <span className="font-medium">
                {unsyncedCount} reading{unsyncedCount === 1 ? '' : 's'} saved on this device only.
              </span>{' '}
              {syncError || 'They’ll sync to the share automatically once you’re back in signal.'} Don’t clear this
              browser’s data before they do — or download the CSV to get them off the phone now.
            </div>
          )}

          {/* GPS control — the whole feature hinges on this being one tap */}
          <div className="px-3 py-2 border-b border-gray-100 flex items-center gap-2">
            <button
              onClick={() => (tracking ? stopTracking() : startTracking())}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium border transition-colors ${
                tracking
                  ? 'bg-blue-600 text-white border-blue-600 hover:bg-blue-700'
                  : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
              }`}
            >
              <LocateFixed className="h-3.5 w-3.5" />
              {tracking ? 'Locating' : 'Locate me'}
            </button>
            {tracking && !following && gps && (
              <button
                onClick={() => {
                  setFollowing(true)
                  centerOn(gps.lat, gps.lng)
                }}
                className="rounded-md border border-gray-300 px-2 py-1.5 text-xs text-gray-700 hover:bg-gray-50"
              >
                Recenter
              </button>
            )}
            <span className="text-[11px] text-gray-500 truncate">
              {gpsError ? (
                <span className="text-red-600">{gpsError}</span>
              ) : gps ? (
                `±${fmtDistance(gps.accuracy)} · sorted nearest first`
              ) : tracking ? (
                'Waiting for a fix…'
              ) : (
                'Turn this on to sort by distance and get bearings'
              )}
            </span>
          </div>

          <div className="flex-1 overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-gray-50 text-gray-500 text-xs uppercase tracking-wide">
                <tr>
                  <th className="text-left font-medium px-3 py-2">Target</th>
                  <th className="text-left font-medium px-2 py-2">Est. height</th>
                  <th className="text-left font-medium px-2 py-2">Measured</th>
                  <th className="text-right font-medium px-2 py-2">Distance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {orderedTargets.map(({ t, distance, bearing, done }) => {
                  const active = t.id === activeTargetId
                  const m = measurements[t.id]
                  const delta = m?.heightM != null && t.heightM != null ? m.heightM - t.heightM : null
                  return (
                    <tr
                      key={t.id}
                      onClick={() => focusTarget(t)}
                      className={`cursor-pointer ${active ? 'bg-green-50' : 'hover:bg-gray-50'} ${
                        done ? '' : 'text-gray-400'
                      }`}
                    >
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="inline-block rounded px-1.5 py-0.5 text-[10px] font-bold shrink-0"
                            style={
                              done
                                ? { background: '#15803d', color: '#fff' }
                                : { background: '#fff', color: '#4b5563', boxShadow: `inset 0 0 0 1.5px ${t.color || DEFAULT_TARGET_COLOR}` }
                            }
                          >
                            {t.code}
                          </span>
                          <span className={`font-mono text-xs truncate ${done ? 'text-gray-600' : 'text-gray-400'}`}>
                            {t.id}
                          </span>
                        </div>
                        {t.group && <div className="text-[10px] text-gray-400 pl-0.5">{t.group}</div>}
                      </td>
                      <td className="px-2 py-2 text-xs tabular-nums whitespace-nowrap">{fmtHeight(t)}</td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        {m ? (
                          <div className="text-xs tabular-nums">
                            <span className="text-sm font-bold text-green-800">
                              {m.heightM != null ? fmtInUnit(m.heightM, unit) : '—'}
                            </span>
                            {delta != null && (
                              <span
                                className={`ml-1.5 ${Math.abs(delta) > 0.3 ? 'text-amber-600' : 'text-gray-400'}`}
                              >
                                {fmtDelta(delta, unit)}
                              </span>
                            )}
                            {m.pending && <span className="ml-1.5 text-amber-600">·unsynced</span>}
                            {m.notes && (
                              <div className="text-[10px] text-gray-500 max-w-[14rem] truncate" title={m.notes}>
                                {m.notes}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-gray-300">not measured</span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-right whitespace-nowrap">
                        {distance != null ? (
                          <span className="inline-flex items-center gap-1 tabular-nums font-medium">
                            <Navigation
                              className="h-3.5 w-3.5 text-green-700 shrink-0"
                              style={{ transform: `rotate(${bearing ?? 0}deg)` }}
                            />
                            {fmtDistance(distance)}
                          </span>
                        ) : (
                          <span className="text-gray-300">—</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p className="px-3 py-3 text-[11px] leading-snug text-gray-400">
              Tap a row to navigate to it, then enter the height you measured in the card at the top. Readings save to
              the share (and to this device first, so a dead signal loses nothing).
            </p>
          </div>
        </div>
      )}

      {/* Bay label on the map while a bay is open */}
      {selectedBay && selectedBay.bayRef && !ordersOpen && (
        <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-[1000] hidden md:flex items-center gap-2 rounded-lg bg-white/95 shadow-lg px-3 py-1.5 text-[13px] text-gray-900 whitespace-nowrap">
          <span className="font-bold">{plotTitle(selectedBay)}</span>
          {selectedBay.species && (
            <>
              <span className="text-gray-400">·</span>
              <span>{selectedBay.species}</span>
            </>
          )}
          {bayCount(selectedBay) != null && (
            <>
              <span className="text-gray-400">·</span>
              <span className="font-semibold tabular-nums">
                {bayCount(selectedBay)!.toLocaleString()} {plotSizes?.unit === 'ft' ? 'trees' : 'plants'}
              </span>
            </>
          )}
        </div>
      )}

      {/* Species card: one species box's container, plant count and sizes */}
      {speciesCard && !ordersOpen && (
        <div
          data-testid="species-card"
          className="absolute z-[1160] left-3 right-3 bottom-14 max-h-[60%] sm:bottom-auto sm:right-auto sm:top-20 sm:w-[22rem] sm:max-h-[calc(100%-9rem)] overflow-y-auto rounded-xl bg-white shadow-xl border border-gray-200 pb-4"
          style={invOpen ? { maxHeight: `calc(${100 - Math.round(invFrac * 100)}% - 6rem)` } : undefined}
        >
          <div className="px-4 pt-2">
            <button
              onClick={() => setSelectedSpecies(null)}
              className="inline-flex items-center gap-1 min-h-[36px] text-[13px] font-semibold text-[#144733] hover:underline"
              aria-label="Close species card"
            >
              <ChevronLeft className="h-4 w-4" />
              Back to map
            </button>
          </div>
          <div className="px-4">
            <div className="text-[13px] font-semibold text-gray-500">
              {speciesBay(speciesCard)} · box {speciesCard.label}
            </div>
            <div className="text-xl font-bold text-gray-900 leading-tight">{speciesCard.common || speciesCard.botanical}</div>
            {speciesCard.common && speciesCard.common !== speciesCard.botanical && <div className="text-sm italic text-gray-600">{speciesCard.botanical}</div>}
            {speciesCard.named_by && <div className="mt-2 text-[12px] text-gray-600">Named by {speciesCard.named_by}</div>}
          </div>
          {(() => {
            const tiles: [string, string][] = [
              [speciesCard.confidence === 'None' ? 'Counted points' : 'Plants', speciesCard.counted_plants ? speciesCard.counted_plants.toLocaleString() : 'Not counted'],
            ]
            if (speciesCard.botanical !== 'No plant seen') tiles.unshift(['Container', containerName(speciesCard.can)])
            if (speciesCard.confidence !== 'None') {
              tiles.push(['Avg height', inchesText(speciesCard.height_in) ?? '—'], ['Avg width', inchesText(speciesCard.width_in) ?? '—'])
              // Caliper is only read on trees with a visible trunk.
              if (speciesCard.caliper_in != null) tiles.push(['Avg caliper', `${speciesCard.caliper_in.toFixed(1)} in`])
            }
            return (
              <>
                <div className="grid grid-cols-2 gap-2 px-4 mt-3">
                  {tiles.map(([k, v]) => (
                    <div key={k} className="rounded-lg bg-[#f6f6f3] px-3 py-2">
                      <div className="text-[11px] text-gray-500">{k}</div>
                      <div className="text-lg font-bold text-[#144733] tabular-nums leading-tight">{v}</div>
                    </div>
                  ))}
                </div>
                {speciesCard.could_also_be && (
                  <div className="mx-4 mt-3 pt-2 border-t border-gray-100 text-sm">
                    <div className="text-[11px] text-gray-500">Could also be</div>
                    <div className="text-gray-900">{speciesCard.could_also_be}</div>
                  </div>
                )}
              </>
            )
          })()}
        </div>
      )}

      {/* Bay panel — one bay's count, sizes and details on the left; confirm or correct it, flag it */}
      {selectedBay && !ordersOpen && (
        <div
          data-tour="bay-card"
          className="absolute z-[1160] left-3 right-3 bottom-14 max-h-[60%] sm:right-auto sm:top-20 sm:w-[22rem] sm:max-h-none overflow-y-auto rounded-xl bg-white shadow-xl border border-gray-200"
          style={invOpen ? { bottom: `calc(${Math.round(invFrac * 100)}% + 0.75rem)` } : undefined}
        >
          <div className="px-4 pt-2">
            <button
              onClick={() => setSelectedBayId(null)}
              className="inline-flex items-center gap-1 min-h-[36px] text-[13px] font-semibold text-[#144733] hover:underline"
              aria-label="Close bay panel"
            >
              <ChevronLeft className="h-4 w-4" />
              Back to map
            </button>
          </div>
          <div className="px-4" data-testid="bay-details">
            {selectedBay.species && <div className="text-[13px] font-semibold text-gray-500">{plotTitle(selectedBay)}</div>}
            <div className="text-xl font-bold text-gray-900 leading-tight">
              {selectedBay.species || (selectedBay.bayRef ? plotTitle(selectedBay) : 'Drawn on the map')}
            </div>
            {selectedBay.countConfidence === 'verified' && !showMethodNotes && (
              <span className="mt-2 inline-flex items-center gap-1 rounded-full bg-[#eef5ef] px-2.5 py-1 text-[12px] font-semibold text-[#144733]">
                <Check className="h-3 w-3" />
                Count reviewed by PLNT
              </span>
            )}
            {showMethodNotes && (selectedBay.bayRef || selectedBay.countConfidence) && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span
                  className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold text-white"
                  style={{ backgroundColor: confidenceMeta(selectedBay.countConfidence).color }}
                >
                  {confidenceMeta(selectedBay.countConfidence).label}
                </span>
                <span className="text-[11px] text-gray-500">{confidenceMeta(selectedBay.countConfidence).note}</span>
              </div>
            )}
          </div>
          {(() => {
            const sz = plotSizes?.plots[selectedBay.id]
            const u = plotSizes?.unit ?? 'in'
            // Whole units (feet to one decimal, for trees); a measured size that rounds to nothing reads "under 1".
            const whole = (v: number) =>
              u === 'ft' ? `${v.toFixed(1)} ft` : Math.round(v) >= 1 ? `${Math.round(v)} ${u}` : `under 1 ${u}`
            const n = bayCount(selectedBay)
            const read = sz?.plants ? `${sz.plants.toLocaleString()} read` : ''
            const tiles: { label: string; value: string; sub: string }[] = [
              {
                label: u === 'ft' ? 'Trees' : 'Plants',
                value: n != null ? n.toLocaleString() : '—',
                sub: selectedBay.manualCount != null ? 'entered by hand' : 'counted',
              },
            ]
            if (sz?.height != null) tiles.push({ label: 'Avg height', value: whole(sz.height), sub: read })
            if (sz?.width != null) tiles.push({ label: 'Avg width', value: whole(sz.width), sub: read })
            if (sz?.caliper_in != null) tiles.push({ label: 'Avg caliper', value: `${sz.caliper_in.toFixed(2)} in`, sub: '' })
            const details: [string, string][] = []
            if (selectedBay.size != null) details.push(['Container', `${selectedBay.size}-Gallon`])
            if (selectedBay.readinessDate) details.push(['Ready', fmtReadiness(selectedBay.readinessDate)])
            if (selectedBay.plantedDate) details.push(['Planted', fmtReadiness(selectedBay.plantedDate)])
            if (selectedBay.block != null) details.push(['Block', String(selectedBay.block)])
            return (
              <>
                <div className="grid gap-2 px-4 mt-3" style={{ gridTemplateColumns: `repeat(${tiles.length > 3 ? 2 : tiles.length}, minmax(0, 1fr))` }}>
                  {tiles.map((t) => (
                    <div key={t.label} className="rounded-lg bg-[#f6f6f3] px-3 py-2">
                      <div className="text-[11px] text-gray-500">{t.label}</div>
                      <div className="text-lg font-bold text-[#144733] tabular-nums leading-tight">{t.value}</div>
                      {t.sub && <div className="text-[11px] text-gray-500">{t.sub}</div>}
                    </div>
                  ))}
                </div>
                {sz && (sz.height != null || sz.width != null || sz.caliper_in != null) && (
                  <div className="px-4 mt-2 text-[11px] text-gray-500 leading-snug" data-testid="plot-size">
                    {sz.note ? sz.note : <>
                    {sz.height != null
                      ? sz.height_from === 'ground'
                        ? 'Height from the ground, pot included. '
                        : sz.height_from === 'soil'
                          ? 'Height above the soil. '
                          : 'Height above the pot rim. '
                      : ''}
                    Estimated from the imagery{sz.plants ? ` on ${sz.plants.toLocaleString()} plants` : ''}.
                    </>}
                  </div>
                )}
                {details.length > 0 && (
                  <div className="px-4 mt-2 text-sm">
                    {details.map(([k, v]) => (
                      <div key={k} className="flex justify-between py-1.5 border-t border-gray-100">
                        <span className="text-gray-500">{k}</span>
                        <span className="text-gray-900">{v}</span>
                      </div>
                    ))}
                  </div>
                )}
                {(selectedInvLine || selectedBay.bayRef) && (
                  <div className="flex gap-2 px-4 mt-3">
                    {selectedInvLine && (
                      <button
                        onClick={showBayInInventory}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-[#144733] px-2 py-2 text-sm font-semibold text-[#144733] hover:bg-[#eef5ef]"
                      >
                        <Table2 className="h-4 w-4" />
                        Show in inventory
                      </button>
                    )}
                    {selectedBay.bayRef && (
                      <button
                        onClick={() => {
                          setBayLinkShown('')
                          copyBayLink(selectedBay.bayRef!)
                        }}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-gray-300 px-2 py-2 text-sm font-semibold text-gray-800 hover:bg-gray-50"
                      >
                        <Link2 className="h-4 w-4" />
                        {bayLinkCopied ? 'Link copied' : 'Copy link to bay'}
                      </button>
                    )}
                  </div>
                )}
                {bayLinkShown && (
                  <input
                    readOnly
                    value={bayLinkShown}
                    onFocus={(e) => e.currentTarget.select()}
                    aria-label="Link to this bay"
                    className="mx-4 mt-2 w-[calc(100%-2rem)] rounded-md border border-gray-300 px-2 py-1.5 text-xs text-gray-700"
                  />
                )}
                <div className="mx-4 mt-3 border-t border-gray-100" />
              </>
            )
          })()}
          {bayHealth && (
            <div className="px-4 pt-2">
              {bayHealth.stressed + bayHealth.sparse > 0 ? (
                <>
                  <div className="flex items-center gap-3 text-xs text-gray-800">
                    <span className="flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-[#ef4444] ring-1 ring-white shrink-0" />
                      <span className="font-semibold tabular-nums">{bayHealth.stressed.toLocaleString()}</span> stressed
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-[#f97316] ring-1 ring-white shrink-0" />
                      <span className="font-semibold tabular-nums">{bayHealth.sparse.toLocaleString()}</span> sparse
                    </span>
                    {bayCount(selectedBay) ? (
                      <span className="text-gray-400 ml-auto tabular-nums">
                        {Math.round(((bayHealth.stressed + bayHealth.sparse) / bayCount(selectedBay)!) * 100)}% of plants
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[11px] text-gray-500 mt-0.5 leading-snug">
                    {bayHealth.reasons.map(([r, n]) => `${r} ${n}`).join(' · ')}
                  </div>
                </>
              ) : (
                <div className="text-xs text-gray-500">No plants flagged in this bay</div>
              )}
            </div>
          )}
          <div className="flex gap-2 px-4 mt-3">
            {correctDraft == null ? (
              <>
                <button
                  onClick={() => reviewCount('confirm')}
                  disabled={countBusy || selectedBay.countConfidence === 'verified'}
                  className="flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm font-medium text-[#0f2e1d] hover:bg-gray-50 disabled:opacity-40"
                >
                  {selectedBay.countConfidence === 'verified' ? 'Verified' : 'Confirm count'}
                </button>
                <button
                  onClick={() => setCorrectDraft(String(bayCount(selectedBay) ?? ''))}
                  className="flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm font-medium text-[#0f2e1d] hover:bg-gray-50"
                >
                  Correct count
                </button>
              </>
            ) : (
              <div className="flex-1 flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  value={correctDraft}
                  onChange={(e) => setCorrectDraft(e.target.value)}
                  aria-label="Corrected plant count"
                  className="w-24 rounded-md border border-gray-300 px-2 py-1.5 text-sm tabular-nums"
                />
                <button
                  onClick={() => reviewCount('correct')}
                  disabled={countBusy}
                  className="rounded-md bg-[#0f2e1d] px-3 py-1.5 text-sm font-medium text-white hover:bg-[#143d27] disabled:opacity-40"
                >
                  Save
                </button>
                <button onClick={() => setCorrectDraft(null)} className="text-sm text-gray-500 hover:text-gray-800">
                  Cancel
                </button>
              </div>
            )}
          </div>
          {selectedBay.bayRef &&
            (bayEdit?.id === selectedBay.id ? (
              <div className="px-4 mt-2 flex flex-col gap-2" data-testid="bay-edit-form">
                <label className="text-[11px] text-gray-500 flex flex-col gap-1">
                  Species
                  <input
                    type="text"
                    list="plnt-species"
                    autoComplete="off"
                    value={bayEdit.species}
                    onChange={(e) => setBayEdit({ ...bayEdit, species: e.target.value })}
                    placeholder="Start typing… e.g. Acer rubrum"
                    className="rounded-md border border-gray-300 px-2 py-1.5 text-sm text-gray-900"
                  />
                </label>
                <label className="text-[11px] text-gray-500 flex flex-col gap-1">
                  Container size (gal)
                  <input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    value={bayEdit.size}
                    onChange={(e) => setBayEdit({ ...bayEdit, size: e.target.value })}
                    placeholder="e.g. 5"
                    className="w-28 rounded-md border border-gray-300 px-2 py-1.5 text-sm text-gray-900 tabular-nums"
                  />
                </label>
                {bayEditError && <p className="text-xs text-red-600">{bayEditError}</p>}
                <div className="flex items-center gap-3">
                  <button
                    onClick={saveBayDetails}
                    disabled={bayEditBusy}
                    className="rounded-md bg-[#0f2e1d] px-3 py-1.5 text-sm font-medium text-white hover:bg-[#143d27] disabled:opacity-40"
                  >
                    {bayEditBusy ? 'Saving…' : 'Save'}
                  </button>
                  <button onClick={() => setBayEdit(null)} className="text-sm text-gray-500 hover:text-gray-800">
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2 px-4 mt-2">
                <button
                  onClick={() => {
                    setBayEditError('')
                    setBayEdit({
                      id: selectedBay.id,
                      species: selectedBay.species || '',
                      size: selectedBay.size != null ? String(selectedBay.size) : '',
                    })
                  }}
                  className="flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm font-medium text-[#0f2e1d] hover:bg-gray-50"
                >
                  Edit details
                </button>
              </div>
            ))}
          {!selectedBay.bayRef && (
            <div className="flex gap-2 px-4 mt-2">
              <button
                onClick={() => startEdit(selectedBay)}
                className="flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm font-medium text-[#0f2e1d] hover:bg-gray-50"
              >
                Edit details
              </button>
              <button
                onClick={() => {
                  deletePlot(selectedBay.id)
                  setSelectedBayId(null)
                }}
                className="flex-1 rounded-md border border-red-200 px-2 py-1.5 text-sm font-medium text-red-600 hover:bg-red-50"
              >
                Delete
              </button>
            </div>
          )}
          <div className="mt-3 border-t border-gray-100 px-4 py-3 flex flex-col gap-2">
            <div className="text-sm font-semibold text-gray-900">Flag this {selectedBay.bayRef ? 'bay' : 'plot'}</div>
            <label className="text-[11px] text-gray-500 flex flex-col gap-1">
              Task
              <select
                value={orderTask}
                onChange={(e) => setOrderTask(e.target.value)}
                className="rounded-md border border-gray-300 px-2 py-1.5 text-sm text-gray-900 bg-white"
              >
                {ORDER_TASKS.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-[11px] text-gray-500 flex flex-col gap-1">
              Note
              <textarea
                value={orderNote}
                onChange={(e) => setOrderNote(e.target.value)}
                rows={2}
                placeholder="What you see and what needs doing"
                className="rounded-md border border-gray-300 px-2 py-1.5 text-sm text-gray-900 resize-y"
              />
            </label>
            <button
              onClick={createOrder}
              disabled={orderBusy}
              className="rounded-md bg-[#0f2e1d] px-3 py-2 text-sm font-medium text-white hover:bg-[#143d27] disabled:opacity-40"
            >
              {orderBusy ? 'Creating…' : 'Create work order'}
            </button>
            {orderMsg && <div className="text-[12px] text-[#1b5e20] bg-[#e8f3ea] rounded-md px-2.5 py-2">{orderMsg}</div>}
          </div>
        </div>
      )}

      {/* Work orders — collapsed trigger (bottom-right) */}
      {!ordersOpen && !fieldOpen && (
        <button
          onClick={() => {
            setInvOpen(false)
            setOrdersOpen(true)
          }}
          className="absolute bottom-3 right-3 z-[1100] flex items-center gap-1.5 rounded-md bg-[#0f2e1d] text-white shadow-lg px-3 py-2 text-sm font-medium hover:bg-[#143d27]"
          title="Work orders"
        >
          <ClipboardList className="h-4 w-4" />
          Orders
          <span className="text-green-300 tabular-nums">({orders.filter((o) => o.status === 'open').length})</span>
          <ChevronUp className="h-4 w-4" />
        </button>
      )}

      {/* Work orders — bottom sheet */}
      {ordersOpen && (
        <div
          className="absolute inset-x-0 bottom-0 z-[1150] flex flex-col bg-white shadow-[0_-4px_20px_rgba(0,0,0,0.15)] rounded-t-xl overflow-hidden"
          style={{ height: '50%' }}
        >
          <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-100">
            <ClipboardList className="h-4 w-4 text-[#0f2e1d] shrink-0" />
            <span className="text-sm font-semibold text-gray-900">Work orders</span>
            <span className="text-xs text-gray-400 tabular-nums">
              {orders.filter((o) => o.status === 'open').length} open · {orders.filter((o) => o.status === 'done').length} done
            </span>
            <div className="ml-auto flex items-center gap-1">
              <button
                onClick={() => window.print()}
                disabled={orders.length === 0}
                className="text-gray-400 hover:text-gray-700 p-1 disabled:opacity-40"
                title="Print the list"
                aria-label="Print the work order list"
              >
                <Download className="h-4 w-4" />
              </button>
              <button
                onClick={() => setOrdersOpen(false)}
                className="text-gray-400 hover:text-gray-700 p-1"
                title="Hide work orders"
                aria-label="Hide work orders"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-auto">
            {orders.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-gray-400 p-6 text-center">
                No work orders yet. Click a bay on the map and use “Flag this bay”.
              </div>
            ) : (
              <ul className="divide-y divide-gray-100">
                {orders.map((o) => (
                  <li key={o.id} className={`flex items-center gap-3 px-3 py-2 ${o.status === 'done' ? 'bg-gray-50 text-gray-500' : ''}`}>
                    <input
                      type="checkbox"
                      checked={o.status === 'done'}
                      onChange={(e) => setOrderStatus(o, e.target.checked ? 'done' : 'open')}
                      aria-label={`Mark ${taskLabel(o.task)} on bay ${orderBayName(o)} done`}
                      className="h-4 w-4 accent-[#0f2e1d]"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-gray-900 truncate">
                        {taskLabel(o.task)} · Bay {orderBayName(o)}
                        {o.plantCountAtCreation != null && (
                          <span className="font-normal text-gray-500"> ({o.plantCountAtCreation.toLocaleString()} plants)</span>
                        )}
                      </div>
                      {o.note && <div className="text-xs text-gray-500 truncate">{o.note}</div>}
                    </div>
                    <div className="text-[11px] text-gray-400 whitespace-nowrap">{new Date(o.createdAt).toLocaleDateString()}</div>
                    {o.plotId && (
                      <button
                        onClick={() => goToBay(o.plotId)}
                        className="rounded-md border border-gray-300 px-2 py-1 text-xs font-medium text-[#0f2e1d] hover:bg-gray-50 whitespace-nowrap"
                      >
                        Open on map
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Inventory drawer — collapsed trigger (bottom-right) */}
      {!invOpen && !fieldOpen && (
        <button
          onClick={() => setInvOpen(true)}
          data-tour="inventory-button"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-[1100] flex items-center gap-1.5 rounded-md bg-[#0f2e1d] text-white shadow-lg px-3 py-2 text-sm font-medium hover:bg-[#143d27]"
          title="Show inventory"
        >
          <Table2 className="h-4 w-4" />
          Inventory
          <span className="text-green-300 tabular-nums">({invLineCount})</span>
          <ChevronUp className="h-4 w-4" />
        </button>
      )}

      {/* Inventory drawer — expandable bottom sheet */}
      {invOpen && (
        <div
          className="absolute inset-x-0 bottom-0 z-[1100] flex flex-col bg-white shadow-[0_-4px_20px_rgba(0,0,0,0.15)] rounded-t-xl overflow-hidden"
          style={{ height: `${Math.round(invFrac * 100)}%` }}
        >
          {/* Drag handle + controls */}
          <div
            onPointerDown={startInvResize}
            className="flex items-center gap-2 px-3 py-2 border-b border-gray-100 cursor-ns-resize touch-none select-none"
          >
            <div className="absolute left-1/2 -translate-x-1/2 top-1.5 h-1 w-10 rounded-full bg-gray-300" />
            <Table2 className="h-4 w-4 text-[#0f2e1d] shrink-0" />
            <span className="text-sm font-semibold text-gray-900">Inventory</span>
            <span className="text-xs text-gray-400 tabular-nums">{invLineCount} lines</span>
            <div className="ml-auto flex items-center gap-1">
              <div ref={dlMenuRef} className="relative">
                <button
                  onClick={() => setDlMenuOpen((o) => !o)}
                  data-tour="download"
                  disabled={invLineCount === 0}
                  className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40"
                  title="Download the inventory (Excel or CSV)"
                  aria-haspopup="menu"
                  aria-expanded={dlMenuOpen}
                >
                  <Download className="h-3.5 w-3.5" />
                  Download
                  <ChevronDown className="h-3 w-3" />
                </button>
                {dlMenuOpen && (
                  <div role="menu" className="absolute right-0 top-full mt-1 z-10 w-56 rounded-lg border border-gray-200 bg-white py-1 shadow-lg">
                    <button
                      role="menuitem"
                      onClick={() => {
                        setDlMenuOpen(false)
                        void exportInventoryXLSX()
                      }}
                      className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-gray-50"
                    >
                      <FileSpreadsheet className="h-4 w-4 mt-0.5 text-[#0f2e1d] shrink-0" />
                      <span>
                        <span className="block text-sm text-gray-900">Excel (.xlsx)</span>
                        <span className="block text-[11px] text-gray-500">Excel, Google Sheets, Numbers</span>
                      </span>
                    </button>
                    <button
                      role="menuitem"
                      onClick={() => {
                        setDlMenuOpen(false)
                        exportInventoryCSV()
                      }}
                      className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-gray-50"
                    >
                      <FileText className="h-4 w-4 mt-0.5 text-[#0f2e1d] shrink-0" />
                      <span>
                        <span className="block text-sm text-gray-900">CSV (.csv)</span>
                        <span className="block text-[11px] text-gray-500">Inventory and accounting software</span>
                      </span>
                    </button>
                  </div>
                )}
              </div>
              <button
                onClick={() => setInvFrac((f) => (f >= 0.95 ? 0.5 : 1))}
                className="text-gray-400 hover:text-gray-700 p-1"
                title={invFrac >= 0.95 ? 'Split with map' : 'Full screen'}
                aria-label={invFrac >= 0.95 ? 'Split with map' : 'Full screen'}
              >
                {invFrac >= 0.95 ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
              <button
                onClick={() => setInvOpen(false)}
                className="text-gray-400 hover:text-gray-700 p-1"
                title="Hide inventory"
                aria-label="Hide inventory"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Table */}
          <div className="flex-1 overflow-auto">
            {invLineCount === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-gray-400 p-6 text-center">
                No species plots yet. Turn on Species and use its “Draw” button to add one.
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-gray-50 text-gray-500 text-xs uppercase tracking-wide">
                  <tr>
                    <th className="text-left font-medium px-3 py-2">Species</th>
                    <th className="text-left font-medium px-3 py-2">Size</th>
                    <th className="text-right font-medium px-3 py-2">Count</th>
                    {showHeightCol && <th className="text-right font-medium px-3 py-2">Avg Height</th>}
                    {hasSpeciesLines && <th className="text-right font-medium px-3 py-2">Avg Width</th>}
                    {showCaliperCol && <th className="text-right font-medium px-3 py-2">Avg Caliper</th>}
                    {showHealthCols && (
                      <>
                        <th className="text-right font-medium px-3 py-2">Stressed</th>
                        <th className="text-right font-medium px-3 py-2">Sparse</th>
                      </>
                    )}
                    <th className="text-left font-medium px-3 py-2">Planted Date</th>
                    <th className="text-left font-medium px-3 py-2">Ready Date</th>
                    <th className="px-3 py-2 w-14"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {speciesSizeGroups.map((ss) => {
                    const expanded = invExpanded.has(ss.key)
                    return (
                      <Fragment key={ss.key}>
                        {/* Species + size rollup — the day-to-day line. Click to drill into blocks. */}
                        <tr
                          data-tour={ss === speciesSizeGroups[0] ? 'inv-first-line' : undefined}
                          className="group hover:bg-gray-50 cursor-pointer"
                          onClick={() =>
                            setInvExpanded((prev) => {
                              const next = new Set(prev)
                              if (next.has(ss.key)) next.delete(ss.key)
                              else next.add(ss.key)
                              return next
                            })
                          }
                        >
                          <td className="px-3 py-2 text-gray-900">
                            <span className="inline-flex items-center gap-1.5">
                              <ChevronRight
                                className={`h-3.5 w-3.5 shrink-0 transition ${
                                  expanded ? 'text-green-700 rotate-90' : 'text-gray-400 group-hover:text-green-700'
                                }`}
                              />
                              {ss.species || <span className="text-gray-300">—</span>}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-gray-700">
                            {ss.size != null ? `${ss.size}-Gallon` : <span className="text-gray-300">—</span>}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums font-semibold text-gray-900">
                            {(() => {
                              const n = sizeGroupCount(ss)
                              if (n == null) return invCounting ? '…' : '—'
                              const src = countSource(sizeGroupIds(ss))
                              return (
                                <span className="inline-flex items-center gap-1">
                                  {n.toLocaleString()}
                                  {src !== 'detected' && (
                                    <span
                                      className="text-[10px] font-normal text-gray-400"
                                      title={
                                        src === 'entered'
                                          ? 'Entered by hand, not counted from the imagery'
                                          : 'Mix of entered and imagery-counted plots'
                                      }
                                    >
                                      {src === 'entered' ? 'entered' : 'mixed'}
                                    </span>
                                  )}
                                </span>
                              )
                            })()}
                          </td>
                          {showHeightCol && (
                            <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                              {fmtInvHeight(sizeAvg(sizeGroupIds(ss), 'height')) ?? <span className="text-gray-300">—</span>}
                            </td>
                          )}
                          {hasSpeciesLines && (
                            <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                              {fmtInvHeight(sizeAvg(sizeGroupIds(ss), 'width')) ?? <span className="text-gray-300">—</span>}
                            </td>
                          )}
                          {showCaliperCol && (
                            <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                              {fmtInvCaliper(sizeAvg(sizeGroupIds(ss), 'caliper_in')) ?? <span className="text-gray-300">—</span>}
                            </td>
                          )}
                          {showHealthCols && healthCells(sizeGroupIds(ss).map((id) => `plot:${id}`))}
                          <td className="px-3 py-2 text-gray-700">
                            {ss.plantedDate ? fmtReadiness(ss.plantedDate) : <span className="text-gray-300">—</span>}
                          </td>
                          <td className="px-3 py-2 text-gray-700">
                            {ss.readinessDate ? fmtReadiness(ss.readinessDate) : <span className="text-gray-300">—</span>}
                          </td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                locatePlots(ss.blocks.flatMap((b) => b.plotIds))
                              }}
                              className="inline-flex items-center text-gray-400 hover:text-green-700 p-0.5"
                              title={`Show on map${ss.blocks.length > 1 ? ` · ${ss.blocks.length} blocks` : ''}`}
                              aria-label="Show on map"
                            >
                              <Crosshair className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>

                        {/* Per-block drill-down (location detail). */}
                        {expanded &&
                          ss.blocks.map((g) => (
                            <tr
                              key={g.key}
                              data-bay-row={g.plotIds.length === 1 ? g.plotIds[0] : undefined}
                              className={selectedBayId && g.plotIds.includes(selectedBayId) ? 'bg-[#eef5ef] font-semibold shadow-[inset_3px_0_0_#144733]' : 'bg-gray-50/60'}
                            >
                              <td
                                className="px-3 py-1.5 pl-9 text-xs"
                                data-tour={ss === speciesSizeGroups[0] && g === ss.blocks[0] ? 'inv-first-block' : undefined}
                              >
                                <button
                                  onClick={() => {
                                    // A line that is one published bay opens that bay's panel; others just frame their plots.
                                    const one = g.plotIds.length === 1 ? plots.find((p) => p.id === g.plotIds[0] && p.bayRef) : null
                                    if (one) goToBay(one.id)
                                    else locatePlots(g.plotIds)
                                  }}
                                  data-tour={g.block != null ? `inv-block-${g.block}` : undefined}
                                  className="inline-flex items-center gap-1 text-gray-500 hover:text-green-700"
                                  title="Show this block on the map"
                                >
                                  <Crosshair className="h-3 w-3 shrink-0" />
                                  {g.block != null ? `Block ${g.block}` : g.bay ? `Bay ${g.bay}` : 'No block'}
                                </button>
                              </td>
                              <td className="px-3 py-1.5" />
                              <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">
                                {(() => {
                                  const n = groupCount(g)
                                  if (n == null) return invCounting ? '…' : '—'
                                  const src = countSource(g.plotIds)
                                  return (
                                    <span className="inline-flex items-center gap-1">
                                      {n.toLocaleString()}
                                      {src !== 'detected' && (
                                        <span className="text-[10px] text-gray-400">
                                          {src === 'entered' ? 'entered' : 'mixed'}
                                        </span>
                                      )}
                                    </span>
                                  )
                                })()}
                              </td>
                              {showHeightCol && (
                                <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">
                                  {fmtInvHeight(sizeAvg(g.plotIds, 'height')) ?? ''}
                                </td>
                              )}
                              {hasSpeciesLines && (
                                <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">
                                  {fmtInvHeight(sizeAvg(g.plotIds, 'width')) ?? ''}
                                </td>
                              )}
                              {showCaliperCol && (
                                <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">
                                  {fmtInvCaliper(sizeAvg(g.plotIds, 'caliper_in')) ?? ''}
                                </td>
                              )}
                              {showHealthCols && healthCells(g.plotIds.map((id) => `plot:${id}`), true)}
                              <td className="px-3 py-1.5 text-xs text-gray-500">
                                {g.plantedDate ? fmtReadiness(g.plantedDate) : ''}
                              </td>
                              <td className="px-3 py-1.5 text-xs text-gray-500">
                                {g.readinessDate ? fmtReadiness(g.readinessDate) : ''}
                              </td>
                              <td className="px-3 py-1.5 text-right whitespace-nowrap">
                                {g.plotIds.length === 1 ? (
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      const plot = plots.find((p) => p.id === g.plotIds[0])
                                      if (plot) startEdit(plot)
                                    }}
                                    className="inline-flex items-center gap-1 text-green-700 hover:text-green-900 text-xs font-medium"
                                    title="Edit this plot"
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                    Edit
                                  </button>
                                ) : (
                                  <span
                                    className="text-xs text-gray-400 tabular-nums"
                                    title={`${g.plotIds.length} plots — edit individually on the map`}
                                  >
                                    {g.plotIds.length} plots
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                      </Fragment>
                    )
                  })}
                  {hasSpeciesLines && (
                    <tr className="bg-[#eef5ef]">
                      <td colSpan={invColCount} className="px-3 py-2 text-xs text-[#144733]">
                        <div className="sticky left-3 max-w-[calc(100vw-1.5rem)]">
                        <span className="font-semibold">
                          Species map{data.viewerIsStaff && !rgbLayer?.speciesBoxesShared && ', PLNT staff only'}.
                        </span>{' '}
                        Named from the photos and not confirmed on the ground unless marked.
                        </div>
                      </td>
                    </tr>
                  )}
                  {speciesLines.map((l) => {
                    const expanded = invExpanded.has(l.key)
                    const none = <span className="text-gray-300">—</span>
                    // Unidentified boxes are different plants, so the line has no average; each box has its own size.
                    const varies = (
                      <span className="text-xs text-gray-500" title="Different plants. Open the line to see the size of each.">
                        varies
                      </span>
                    )
                    return (
                      <Fragment key={l.key}>
                        <tr
                          data-testid="species-line"
                          className="group hover:bg-gray-50 cursor-pointer"
                          onClick={() =>
                            setInvExpanded((prev) => {
                              const next = new Set(prev)
                              if (next.has(l.key)) next.delete(l.key)
                              else next.add(l.key)
                              return next
                            })
                          }
                        >
                          <td className="px-3 py-2 text-gray-900">
                            <span className="inline-flex items-center gap-1.5">
                              <ChevronRight
                                className={`h-3.5 w-3.5 shrink-0 transition ${
                                  expanded ? 'text-green-700 rotate-90' : 'text-gray-400 group-hover:text-green-700'
                                }`}
                              />
                              <span>
                                {l.common || l.botanical}
                                {l.common && l.common !== l.botanical && <span className="ml-1.5 text-xs italic text-gray-500">{l.botanical}</span>}
                              </span>
                            </span>
                          </td>
                          <td className="px-3 py-2 text-gray-700">
                            {l.botanical === 'No plant seen' ? none : containerName(l.can)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums font-semibold text-gray-900">
                            {l.count.toLocaleString()}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                            {inchesText(l.height) ?? (l.boxes.some((b) => b.height_in != null) ? varies : none)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                            {inchesText(l.width) ?? (l.boxes.some((b) => b.width_in != null) ? varies : none)}
                          </td>
                          {showCaliperCol && (
                            <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                              {l.caliper != null ? `${l.caliper.toFixed(1)} in` : none}
                            </td>
                          )}
                          {showHealthCols && healthCells(l.boxes.map((b) => `box:${b.label}`))}
                          <td className="px-3 py-2">{none}</td>
                          <td className="px-3 py-2">{none}</td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                showSpeciesOnMap(l.boxes.map((b) => b.label))
                              }}
                              className="inline-flex items-center text-gray-400 hover:text-green-700 p-0.5"
                              title={`Show on map${l.boxes.length > 1 ? ` · ${l.boxes.length} boxes` : ''}`}
                              aria-label="Show on map"
                            >
                              <Crosshair className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                        {expanded &&
                          l.boxes.map((b) => (
                            <tr
                              key={b.label}
                              className={
                                selectedSpecies === b.label
                                  ? 'bg-[#eef5ef] font-semibold shadow-[inset_3px_0_0_#144733]'
                                  : 'bg-gray-50/60'
                              }
                            >
                              <td className="px-3 py-1.5 pl-9 text-xs">
                                <button
                                  onClick={() => showSpeciesOnMap([b.label])}
                                  className="inline-flex items-center gap-1 text-gray-500 hover:text-green-700"
                                  title="Show this box on the map"
                                >
                                  <Crosshair className="h-3 w-3 shrink-0" />
                                  {speciesBay(b)} · box {b.label}
                                  {speciesNamed(b) && (
                                    <span className="text-gray-400">
                                      · {b.named_by ? `named by ${b.named_by}` : `${b.confidence.toLowerCase()} confidence`}
                                    </span>
                                  )}
                                </button>
                              </td>
                              <td className="px-3 py-1.5" />
                              <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">
                                {b.counted_plants.toLocaleString()}
                              </td>
                              <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">{inchesText(b.height_in)}</td>
                              <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">{inchesText(b.width_in)}</td>
                              {showCaliperCol && (
                                <td className="px-3 py-1.5 text-right tabular-nums text-xs text-gray-600">
                                  {b.caliper_in != null ? `${b.caliper_in.toFixed(1)} in` : ''}
                                </td>
                              )}
                              {showHealthCols && healthCells([`box:${b.label}`], true)}
                              <td colSpan={3} />
                            </tr>
                          ))}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

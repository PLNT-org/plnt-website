import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { BUCKETS, getSignedUrl } from '@/lib/supabase/storage'
import { signAccessToken, signTileSource, signEditToken, signSpeciesToken } from '@/lib/share/access-token'
import { readSpeciesPicks } from '@/lib/share/species-picks'
import { logShareAccess } from '@/lib/share/access-log'
import { hasAcceptedTerms, recordTermsAcceptance, termsApplyTo } from '@/lib/share/terms'
import { PRIVACY_VERSION, TERMS_VERSION } from '@/lib/legal'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

const SIGNED_URL_TTL = 21600 // 6 hours — covers a long viewing session before tiles need re-auth

interface StoredLayer {
  type: 'rgb' | 'ndvi' | 'ndre' | 'chm'
  storage_path: string
  bounds: { north: number; south: number; east: number; west: number }
  value_min?: number
  value_max?: number
  tiled?: boolean
  plant_count?: number
  points_path?: string
  health_path?: string // flagged plants ([[lat,lng,kind,reason],...]) next to points.json
  species_boxes_path?: string // GeoJSON of blocks named by eye from the photos, unconfirmed. Sent to PLNT staff and species_emails only.
  // The same boxes as everyone else on the share may see them (no working notes such as points without
  // a plant). Absent = the boxes are staff only.
  species_boxes_client_path?: string
  // People besides PLNT staff who get the staff species map and may choose a box's species. Each must
  // also be on the share's allowlist.
  species_emails?: string[]
  plot_size_path?: string // average plant size per plot ({unit, plots: {plotId: {height, width, ...}}})
  // Optional: only these viewer emails receive the sizes. Absent = everyone on the share.
  plot_size_emails?: string[]
  // List this flight's published bays that carry a species in the inventory (e.g. tree species blocks).
  inventory_bays?: boolean
  // When present, only these addresses get the health flags (staff review before a client sees them).
  health_emails?: string[]
  // People besides PLNT staff who may add and remove plants on this link. Each must also be on the
  // allowlist by name. Set on any flight's layer, it covers the whole link.
  edit_emails?: string[]
  max_zoom?: number // deepest zoom level tiles were generated for (default 22)
  // A handful of identified specimens to walk to and verify in the field.
  field_targets_path?: string
  field_targets_label?: string
  // When present, only these addresses get the targets — the rest of the
  // allowlist never learns the layer exists (internal QA points, ground truth).
  field_targets_emails?: string[]
}

interface StoredFlight {
  key: string
  date: string | null
  label?: string | null // shown in the dropdown instead of the date when set
  bounds?: { north: number; south: number; east: number; west: number }
  layers: StoredLayer[]
  // Multi-site shares (the demo link): each flight is a different site.
  site_label?: string | null // shown under the share title while this flight is open
  order?: number // dropdown position (ascending); flights without one sort by date after
  // Documents for this flight (e.g. a health report PDF), opened from the share header.
  // `emails`: only these viewers get the document. Absent = everyone on the share; empty = nobody.
  reports?: { title: string; path: string; emails?: string[] }[]
  tiles_prefix?: string // borrow another share's tiles: '<shareId>/<flightKey>' or '<shareId>' (legacy)
}

// Dropdown order: explicit `order` first, then newest date first.
function flightSort(a: { order?: number; date: string | null }, b: { order?: number; date: string | null }) {
  const ao = a.order ?? Infinity
  const bo = b.order ?? Infinity
  if (ao !== bo) return ao - bo
  return String(b.date || '').localeCompare(String(a.date || ''))
}

// Gated XYZ tile URL template — served through the proxy that validates the
// access token and streams from the private property-shares bucket. `flightKey`
// selects the dated orthophoto within the share.
function tileUrlTemplate(flightKey: string, layerType: string, accessToken: string, src?: string): string {
  const s = src ? `&s=${src}` : ''
  return `/api/share/tiles/${flightKey}/${layerType}/{z}/{x}/{y}?k=${accessToken}${s}`
}

// POST - Redeem a share link. Requires an email on the share's allowlist.
// On success, returns short-lived signed URLs for each layer's COG.
export async function POST(
  request: NextRequest,
  { params }: { params: { token: string } }
) {
  try {
    const { email, acceptTerms } = await request.json()
    const normalizedEmail = String(email || '').trim().toLowerCase()

    if (!normalizedEmail.includes('@')) {
      await logShareAccess({ request, linkType: 'share', token: params.token, outcome: 'invalid_email' })
      return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 })
    }

    const { data: share, error } = await supabaseAdmin
      .from('property_shares')
      .select('id, title, client_name, bounds, layers, flights, allowed_emails, expires_at')
      .eq('token', params.token)
      .single()

    if (error || !share) {
      await logShareAccess({
        request, linkType: 'share', token: params.token, outcome: 'not_found', email: normalizedEmail,
      })
      return NextResponse.json({ error: 'This share link is invalid.' }, { status: 404 })
    }

    if (share.expires_at && new Date(share.expires_at) < new Date()) {
      await logShareAccess({
        request, linkType: 'share', token: params.token, outcome: 'expired',
        email: normalizedEmail, shareId: share.id,
      })
      return NextResponse.json({ error: 'This share link has expired.' }, { status: 410 })
    }

    const allowed: string[] = share.allowed_emails || []
    // '*' on the allowlist opens the link to anyone who enters an email (the
    // demo link). An entry starting with '@' (e.g. '@client.com') admits any
    // address at exactly that domain. The email is still asked for and logged.
    const openToAnyone = allowed.includes('*')
    const emailDomain = '@' + normalizedEmail.split('@').pop()
    const domainAllowed = allowed.some((e) => e.startsWith('@') && e.trim().toLowerCase() === emailDomain)
    if (!openToAnyone && !domainAllowed && !allowed.includes(normalizedEmail)) {
      await logShareAccess({
        request, linkType: 'share', token: params.token, outcome: 'denied_email',
        email: normalizedEmail, shareId: share.id,
      })
      return NextResponse.json(
        { error: 'This email is not authorized to view this survey.' },
        { status: 403 }
      )
    }

    // First sign-in (or new versions of the documents): a client must agree to the Terms of Use and
    // Privacy Policy before anything on the link is sent. The page shows the checkbox on this answer.
    if (termsApplyTo(normalizedEmail)) {
      let accepted: boolean
      try {
        accepted = await hasAcceptedTerms(normalizedEmail)
        if (!accepted && acceptTerms === true) {
          await recordTermsAcceptance(request, normalizedEmail, share.id)
          accepted = true
        }
      } catch {
        return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 503 })
      }
      if (!accepted) {
        await logShareAccess({
          request, linkType: 'share', token: params.token, outcome: 'terms_required',
          email: normalizedEmail, shareId: share.id,
        })
        return NextResponse.json(
          { error: 'Please agree to the Terms of Use and Privacy Policy to continue.', termsRequired: true,
            termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION },
          { status: 403 }
        )
      }
    }

    await logShareAccess({
      request, linkType: 'share', token: params.token, outcome: 'granted',
      email: normalizedEmail, shareId: share.id,
    })

    const accessToken = signAccessToken(share.id)
    // PLNT staff: an @plnt.net address listed on this share by name (not let in by '*' or a domain
    // rule). Staff get the add/remove tool and see edits marked as edits.
    const viewerIsStaff = normalizedEmail.endsWith('@plnt.net') && allowed.includes(normalizedEmail)
    // Named editors of this link get the same add/remove tool, but are not staff.
    const viewerIsEditor =
      allowed.includes(normalizedEmail) &&
      (Array.isArray(share.flights) ? (share.flights as StoredFlight[]) : []).some((f) =>
        (f.layers || []).some((l) => l.edit_emails?.some((e) => e.trim().toLowerCase() === normalizedEmail))
      )
    const editToken = viewerIsStaff || viewerIsEditor ? signEditToken(share.id, normalizedEmail) : undefined

    // Field targets can be scoped to a subset of the allowlist; an absent list
    // means "everyone who can open this share".
    const canSeeFieldTargets = (layer: StoredLayer) =>
      !layer.field_targets_emails?.length ||
      layer.field_targets_emails.map((e) => e.trim().toLowerCase()).includes(normalizedEmail)

    // Health flags likewise: an absent list means everyone on the share sees them.
    const canSeeHealth = (layer: StoredLayer) =>
      !layer.health_emails?.length ||
      layer.health_emails.map((e) => e.trim().toLowerCase()).includes(normalizedEmail)

    // And average plant sizes. An empty list means nobody, so a bad edit can't open them to clients.
    const canSeePlotSizes = (layer: StoredLayer) =>
      !layer.plot_size_emails ||
      layer.plot_size_emails.map((e) => e.trim().toLowerCase()).includes(normalizedEmail)

    // The species map: staff and the people listed for it get the working file and may name its boxes.
    const canPickSpecies = (layer: StoredLayer) =>
      viewerIsStaff ||
      (allowed.includes(normalizedEmail) &&
        !!layer.species_emails?.some((e) => e.trim().toLowerCase() === normalizedEmail))
    const allLayers = (Array.isArray(share.flights) ? (share.flights as StoredFlight[]) : []).flatMap((f) => f.layers || [])
    const speciesPicks = allLayers.some((l) => l.species_boxes_client_path || (l.species_boxes_path && canPickSpecies(l)))
      ? await readSpeciesPicks(share.id)
      : null

    // Resolve a stored layer into client-ready URLs for a given flight.
    const resolveLayer = async (flightKey: string, layer: StoredLayer, tilesPrefix?: string) => {
      const base = {
        type: layer.type,
        bounds: layer.bounds,
        value_min: layer.value_min,
        value_max: layer.value_max,
        plant_count: layer.plant_count,
        maxNativeZoom: layer.max_zoom ?? 22,
        inventoryBays: layer.inventory_bays === true,
      }
      if (layer.tiled) {
        const out: Record<string, any> = { ...base, tilesUrl: tileUrlTemplate(
            flightKey,
            layer.type,
            accessToken,
            tilesPrefix ? signTileSource(share.id, flightKey, tilesPrefix) : undefined
          ),
        }
        if (layer.storage_path) {
          try {
            out.url = await getSignedUrl(BUCKETS.PROPERTY_SHARES, layer.storage_path, SIGNED_URL_TTL)
          } catch {
            // COG not archived — fine, the legend slider just won't recolor live.
          }
        }
        if (layer.points_path) {
          try {
            out.pointsUrl = await getSignedUrl(BUCKETS.PROPERTY_SHARES, layer.points_path, SIGNED_URL_TTL)
          } catch {
            // No points file — map just won't draw per-plant dots.
          }
        }
        if (layer.health_path && canSeeHealth(layer)) {
          try {
            out.healthUrl = await getSignedUrl(BUCKETS.PROPERTY_SHARES, layer.health_path, SIGNED_URL_TTL)
          } catch {
            // No health file — dots just stay green.
          }
        }
        // Staff and the map's named people get the working file; everyone else only the version published for them, if there is one.
        const speciesPath = canPickSpecies(layer)
          ? layer.species_boxes_path ?? layer.species_boxes_client_path
          : layer.species_boxes_client_path
        if (speciesPath) {
          try {
            out.speciesBoxesUrl = await getSignedUrl(BUCKETS.PROPERTY_SHARES, speciesPath, SIGNED_URL_TTL)
            out.speciesBoxesShared = !!layer.species_boxes_client_path
            if (viewerIsStaff) out.speciesGuests = layer.species_emails?.length ?? 0
            if (speciesPicks) {
              // Other people's addresses go to staff only.
              const by = (e: string) =>
                viewerIsStaff || e === normalizedEmail ? e : e.endsWith('@plnt.net') ? 'PLNT' : 'someone on this link'
              out.speciesPicks = Object.fromEntries(
                Array.from(speciesPicks.get(flightKey) ?? [], ([label, p]) => [label, { species: p.species, by: by(p.by) }])
              )
              if (canPickSpecies(layer)) out.speciesPickToken = signSpeciesToken(share.id, flightKey, normalizedEmail)
            }
          } catch {
            // No species file: the map just doesn't offer the boxes.
          }
        }
        if (layer.plot_size_path && canSeePlotSizes(layer)) {
          try {
            out.plotSizeUrl = await getSignedUrl(BUCKETS.PROPERTY_SHARES, layer.plot_size_path, SIGNED_URL_TTL)
          } catch {
            // No size file — plot cards just don't show an average size.
          }
        }
        if (layer.field_targets_path && canSeeFieldTargets(layer)) {
          try {
            out.fieldTargetsUrl = await getSignedUrl(
              BUCKETS.PROPERTY_SHARES,
              layer.field_targets_path,
              SIGNED_URL_TTL
            )
            out.fieldTargetsLabel = layer.field_targets_label || 'Field targets'
          } catch {
            // No targets file — Field mode just won't be offered.
          }
        }
        return out
      }
      return { ...base, url: await getSignedUrl(BUCKETS.PROPERTY_SHARES, layer.storage_path, SIGNED_URL_TTL) }
    }

    // A report can be limited to named viewers (staff review before a client sees it). As with sizes,
    // an empty list means nobody.
    const canSeeReport = (r: { emails?: string[] }) =>
      !r.emails || r.emails.map((e) => e.trim().toLowerCase()).includes(normalizedEmail)

    // A report whose file can't be signed is left out rather than failing the whole share.
    const resolveReports = async (reports: StoredFlight['reports']) => {
      const out: { title: string; url: string }[] = []
      for (const r of (reports || []).filter(canSeeReport)) {
        try {
          out.push({ title: r.title, url: await getSignedUrl(BUCKETS.PROPERTY_SHARES, r.path, SIGNED_URL_TTL) })
        } catch {
          // Missing file — no button for it.
        }
      }
      return out
    }

    // Build the dated flights. Fall back to a single 'legacy' flight from the
    // share's top-level layers if it hasn't been backfilled yet.
    const storedFlights: StoredFlight[] =
      Array.isArray(share.flights) && share.flights.length > 0
        ? share.flights
        : [{ key: 'legacy', date: null, bounds: share.bounds, layers: Array.isArray(share.layers) ? share.layers : [] }]

    const flights = await Promise.all(
      storedFlights.map(async (f) => ({
        key: f.key,
        date: f.date ?? null,
        label: f.label ?? null,
        site_label: f.site_label ?? null,
        order: f.order,
        bounds: f.bounds ?? share.bounds,
        layers: await Promise.all((f.layers || []).map((l) => resolveLayer(f.key, l, f.tiles_prefix))),
        reports: await resolveReports(f.reports),
      }))
    )
    // Explicit order first, then newest first (nulls last).
    flights.sort(flightSort)

    const latest = flights[0]
    const layers = latest?.layers ?? []

    // Per-share view policy: confine the map to the surveyed parcel — the
    // landing view is the zoom floor and panning is clamped to it. Stored on
    // the layer JSON (same place the field-targets policy lives).
    const lockToParcel =
      (Array.isArray(share.layers) ? share.layers : []).some((l: any) => l?.lock_to_parcel) ||
      storedFlights.some((f) => (f.layers || []).some((l: any) => (l as any)?.lock_to_parcel))

    // Locations for the switcher: other parcels this email can view, scoped to
    // the SAME client as this share so one client's link never lists another
    // client's parcels (e.g. the operator, who is on everything). Gated by having
    // just cleared this share's email check above.
    const sameClient = (share.client_name || '').trim().toLowerCase()
    const { data: locShares } = await supabaseAdmin
      .from('property_shares')
      .select('token, title, client_name, expires_at, flights')
      .contains('allowed_emails', [normalizedEmail])
    const now = Date.now()
    const locations = (locShares || [])
      .filter((s) => (s.client_name || '').trim().toLowerCase() === sameClient)
      .filter((s) => !s.expires_at || new Date(s.expires_at).getTime() > now)
      .map((s) => {
        const fl: StoredFlight[] =
          Array.isArray(s.flights) && s.flights.length > 0 ? s.flights : [{ key: 'legacy', date: null, layers: [] }]
        return {
          token: s.token,
          title: s.title,
          client_name: s.client_name,
          // Just keys + dates + labels for the per-parcel dropdown (newest first).
          flights: fl
            .map((f) => ({ key: f.key, date: f.date ?? null, label: f.label ?? null, order: f.order }))
            .sort(flightSort),
        }
      })
    // A viewer let in by the '*' or '@domain' rule isn't on this share's list, so the query
    // above misses it; add the share itself so its dropdown still shows.
    if (!locations.some((l) => l.token === params.token)) {
      locations.unshift({
        token: params.token,
        title: share.title,
        client_name: share.client_name,
        flights: storedFlights
          .map((f) => ({ key: f.key, date: f.date ?? null, label: f.label ?? null, order: f.order }))
          .sort(flightSort),
      })
    }

    // Optional guided walkthrough: `<shareId>/tour.json` in the share's folder
    // (steps the viewer through hand-counted blocks, then the inventory). Most
    // shares have none; the viewer only offers the walkthrough when this is set.
    // SHARE_TOUR_URL_OVERRIDE points a dev server at a local copy instead.
    let tourUrl: string | undefined
    if (process.env.SHARE_TOUR_URL_OVERRIDE) {
      tourUrl = process.env.SHARE_TOUR_URL_OVERRIDE
    } else {
      try {
        tourUrl = await getSignedUrl(BUCKETS.PROPERTY_SHARES, `${share.id}/tour.json`, SIGNED_URL_TTL)
      } catch {
        // No tour file — nothing to offer.
      }
    }

    return NextResponse.json({
      title: share.title,
      client_name: share.client_name,
      bounds: latest?.bounds ?? share.bounds,
      layers, // latest flight's layers (back-compat)
      // Lets the viewer call the gated plots API (draw/save boundary plots).
      accessToken,
      viewerIsStaff,
      // Staff and this link's named editors: lets the viewer add/remove plants.
      editToken,
      // All locations (shares) this email can view; powers the location dropdown.
      locations,
      // Dated orthophoto sets; powers the flight-date dropdown.
      flights,
      // When true the map won't zoom or pan beyond the surveyed parcel.
      lockToParcel,
      // Signed URL of the walkthrough steps, when this share has one.
      tourUrl,
    })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to load share' },
      { status: 500 }
    )
  }
}

// Review counts: a plant count PLNT staff upload to a gated link to look at on the map before it is
// published. Only proven staff can list or open them; clients keep seeing the published count.
//
// Files in the private property-shares bucket, so no table is needed:
//   <shareId>/review/<flightKey>/<id>.json        [[lat, lng], ...]
//   <shareId>/review/<flightKey>/<id>.meta.json   ReviewCountMeta
// Dots added or removed while reviewing are stored in share_point_edits under reviewFlightKey(), apart
// from the published count's edits.

export interface ReviewCountMeta {
  id: string
  flightKey: string
  name: string
  plantCount: number
  uploadedBy: string
  createdAt: string
}

export interface ReviewCount extends ReviewCountMeta {
  pointsUrl: string
  canDelete: boolean
}

export const REVIEW_MARK = '~review~'
export const reviewFlightKey = (flightKey: string, id: string) => `${flightKey}${REVIEW_MARK}${id}`
export const MAX_REVIEW_POINTS = 500_000
export const MAX_REVIEW_COUNTS = 30 // per flight

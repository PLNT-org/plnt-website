import { createHmac, timingSafeEqual } from 'crypto'

// Short-lived, stateless token proving a viewer cleared a share's email gate.
// Format: `${shareId}.${expMs}.${hmac}` — verified without a DB lookup so it can
// gate every tile request cheaply. Signed with the server-only service role key.

const TTL_MS = 6 * 60 * 60 * 1000 // 6 hours

function secret(): string {
  const s = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!s) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required to sign access tokens')
  return s
}

function hmac(payload: string): string {
  return createHmac('sha256', secret()).update(payload).digest('base64url')
}

export function signAccessToken(shareId: string): string {
  const exp = Date.now() + TTL_MS
  const payload = `${shareId}.${exp}`
  return `${payload}.${hmac(payload)}`
}

export function verifyAccessToken(token: string): { shareId: string } | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [shareId, expStr, sig] = parts
  const expected = hmac(`${shareId}.${expStr}`)
  // Constant-time compare; lengths must match for timingSafeEqual.
  if (sig.length !== expected.length) return null
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null
  const exp = Number(expStr)
  if (!Number.isFinite(exp) || exp < Date.now()) return null
  return { shareId }
}

// Edit token: issued with the access token when the viewer is PLNT staff (an @plnt.net address
// listed on the share by name) or one of the share's named editors (edit_emails). The points API requires it to add or remove plants, so
// clients see the corrected count but cannot change it.
export function signEditToken(shareId: string): string {
  const exp = Date.now() + TTL_MS
  return `${shareId}.${exp}.${hmac(`edit|${shareId}|${exp}`)}`
}

export function verifyEditToken(token: string, shareId: string): boolean {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== shareId) return false
  const expected = hmac(`edit|${parts[0]}|${parts[1]}`)
  if (parts[2].length !== expected.length) return false
  if (!timingSafeEqual(Buffer.from(parts[2]), Buffer.from(expected))) return false
  const exp = Number(parts[1])
  return Number.isFinite(exp) && exp >= Date.now()
}

// A flight can borrow another share's tile pyramid (the demo link shows other
// nurseries' imagery without copying it). The access route signs the borrowed
// storage prefix for this share + flight; the tile proxy accepts only a prefix
// carrying that signature, so a viewer can never point it at another folder.
export function signTileSource(shareId: string, flightKey: string, prefix: string): string {
  const p = Buffer.from(prefix).toString('base64url')
  return `${p}.${hmac(`tiles|${shareId}|${flightKey}|${prefix}`)}`
}

export function verifyTileSource(shareId: string, flightKey: string, src: string): string | null {
  const [p, sig] = src.split('.')
  if (!p || !sig) return null
  const prefix = Buffer.from(p, 'base64url').toString()
  const expected = hmac(`tiles|${shareId}|${flightKey}|${prefix}`)
  if (sig.length !== expected.length) return null
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null
  return prefix
}

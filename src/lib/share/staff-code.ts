import { createHmac, randomInt, timingSafeEqual } from 'crypto'
import type { NextRequest, NextResponse } from 'next/server'

// Proof that a viewer who typed a PLNT staff address really reads that mailbox.
//
// The share gate only asks for an email, which is enough for a client to look at their own survey but not
// to hand out editing rights. A staff address therefore also needs a code we email to it. Passing the
// code sets a signed cookie, so a device is asked once every 30 days.
//
// Everything here is stateless (signed with the server-only service role key), so it needs no table:
//   challenge  proves which code was sent to which address, without revealing the code
//   cookie     proves this browser passed a code for an address
// The code is 8 characters from a 30-letter alphabet (about 6.5e11 combinations) and lives 10 minutes,
// so guessing is hopeless even without an attempt counter.

const CODE_TTL_MS = 10 * 60 * 1000
const COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789' // no 0/O, 1/I/L, U
const CODE_LENGTH = 8
export const STAFF_COOKIE = 'plnt_staff'

function hmac(payload: string): string {
  const s = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!s) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required to sign staff codes')
  return createHmac('sha256', s).update(payload).digest('base64url')
}

function sameSignature(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const b64 = (s: string) => Buffer.from(s).toString('base64url')
const cleanCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '')

// Staff on a share: an @plnt.net address listed on it by name (not let in by '*' or a domain rule).
export function isListedStaff(email: string, allowedEmails: string[]): boolean {
  return email.endsWith('@plnt.net') && email.length > '@plnt.net'.length && allowedEmails.includes(email)
}

export function createStaffCode(email: string): { code: string; challenge: string } {
  let code = ''
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)]
  const exp = Date.now() + CODE_TTL_MS
  return { code, challenge: `${exp}.${hmac(`staff-code|${email}|${exp}|${code}`)}` }
}

export function checkStaffCode(email: string, code: string, challenge: string): boolean {
  const parts = challenge.split('.')
  if (parts.length !== 2) return false
  const exp = Number(parts[0])
  if (!Number.isFinite(exp) || exp < Date.now()) return false
  return sameSignature(parts[1], hmac(`staff-code|${email}|${parts[0]}|${cleanCode(code)}`))
}

export function setStaffCookie(response: NextResponse, email: string) {
  const exp = Date.now() + COOKIE_TTL_MS
  response.cookies.set(STAFF_COOKIE, `${b64(email)}.${exp}.${hmac(`staff-cookie|${email}|${exp}`)}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/share',
    maxAge: COOKIE_TTL_MS / 1000,
  })
}

// The staff address this browser has proven, or null.
export function verifiedStaffEmail(request: NextRequest): string | null {
  const parts = (request.cookies.get(STAFF_COOKIE)?.value ?? '').split('.')
  if (parts.length !== 3) return null
  const email = Buffer.from(parts[0], 'base64url').toString()
  const exp = Number(parts[1])
  if (!Number.isFinite(exp) || exp < Date.now()) return null
  return sameSignature(parts[2], hmac(`staff-cookie|${email}|${parts[1]}`)) ? email : null
}

// At most 5 codes per address in 10 minutes. Held in memory, so each server instance counts on its own:
// it stops a stuck button or a casual nuisance from flooding a mailbox, and is not a security control.
const recentSends = new Map<string, number[]>()
export function mayEmailCode(email: string): boolean {
  const now = Date.now()
  const times = (recentSends.get(email) ?? []).filter((t) => now - t < CODE_TTL_MS)
  if (times.length >= 5) return false
  recentSends.set(email, [...times, now])
  return true
}

// Resend delivers to other people only from a domain verified in our Resend account, so
// CONTACT_NOTIFY_FROM must be an address on that domain for staff codes to arrive.
export async function emailStaffCode(email: string, code: string): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    console.error('[staff-code] RESEND_API_KEY not set')
    return false
  }
  const shown = `${code.slice(0, 4)}-${code.slice(4)}`
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.CONTACT_NOTIFY_FROM || 'PLNT <onboarding@resend.dev>',
        to: [email],
        subject: 'Your PLNT sign-in code',
        text: `Your PLNT staff sign-in code is ${shown}. It works for 10 minutes.\n\nIf you did not ask for it, someone typed your address on a PLNT survey link. They cannot get in without this code.`,
      }),
    })
    if (!res.ok) console.error('[staff-code] Resend failed:', res.status, await res.text())
    return res.ok
  } catch (err) {
    console.error('[staff-code] Resend threw:', err)
    return false
  }
}

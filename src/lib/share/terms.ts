import { NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { PRIVACY_VERSION, TERMS_VERSION } from '@/lib/legal'

// The record of who agreed to the Terms of Use and Privacy Policy on a gated link. See
// supabase/migrations/20261222_add_share_terms_acceptances.sql.

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

function clientIp(request: NextRequest): string | null {
  const fwd = request.headers.get('x-forwarded-for')
  if (fwd) return fwd.split(',')[0].trim().slice(0, 100) || null
  return request.headers.get('x-real-ip')?.slice(0, 100) || null
}

// PLNT staff (any @plnt.net address) are never asked.
export function termsApplyTo(email: string): boolean {
  return !email.endsWith('@plnt.net')
}

// Has this address agreed to the current versions of both documents? Throws if the record can't be
// read, so a database problem never lets someone past the agreement.
export async function hasAcceptedTerms(email: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('share_terms_acceptances')
    .select('id')
    .eq('email', email)
    .eq('terms_version', TERMS_VERSION)
    .eq('privacy_version', PRIVACY_VERSION)
    .limit(1)
  if (error) throw new Error('Could not check the terms agreement.')
  return (data || []).length > 0
}

// Save an agreement. Throws if it can't be saved, so nobody gets in without a record.
export async function recordTermsAcceptance(request: NextRequest, email: string, shareId: string): Promise<void> {
  const { error } = await supabaseAdmin.from('share_terms_acceptances').insert({
    email,
    terms_version: TERMS_VERSION,
    privacy_version: PRIVACY_VERSION,
    share_id: shareId,
    ip: clientIp(request),
    user_agent: request.headers.get('user-agent')?.slice(0, 500) ?? null,
  })
  if (error) throw new Error('Could not save the terms agreement.')
}

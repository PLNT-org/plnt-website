import type { Metadata } from 'next'
import LegalPage from '@/components/legal/legal-page'
import doc from '@/content/legal/terms'

export const metadata: Metadata = { title: 'Terms of Use | PLNT' }

export default function TermsPage() {
  return <LegalPage doc={doc} other={{ href: '/privacy', label: 'Privacy Policy' }} />
}

import type { Metadata } from 'next'
import LegalPage from '@/components/legal/legal-page'
import doc from '@/content/legal/privacy'

export const metadata: Metadata = { title: 'Privacy Policy | PLNT' }

export default function PrivacyPage() {
  return <LegalPage doc={doc} other={{ href: '/terms', label: 'Terms of Use' }} />
}

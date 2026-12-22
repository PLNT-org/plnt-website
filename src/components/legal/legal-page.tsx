import Image from 'next/image'
import Link from 'next/link'
import type { ReactNode } from 'react'
import type { LegalBlock, LegalDoc } from '@/content/legal/types'

// Turn the few things in the documents that should be clickable into links: the contact address, and
// the Terms' placeholder for where the Privacy Policy lives.
function linkify(text: string): ReactNode[] {
  return text.split(/(\[PRIVACY POLICY LINK\]|[\w.+-]+@plnt\.net)/g).map((part, i) => {
    if (part === '[PRIVACY POLICY LINK]')
      return (
        <Link key={i} href="/privacy" className="text-green-700 underline hover:text-green-800">
          plnt.net/privacy
        </Link>
      )
    if (/^[\w.+-]+@plnt\.net$/.test(part))
      return (
        <a key={i} href={`mailto:${part}`} className="text-green-700 underline hover:text-green-800">
          {part}
        </a>
      )
    return part
  })
}

// Bullets that follow each other become one list.
function group(blocks: LegalBlock[]) {
  const out: (LegalBlock | { t: 'ul'; items: string[] })[] = []
  for (const b of blocks) {
    const last = out[out.length - 1]
    if (b.t === 'li') {
      if (last && last.t === 'ul') last.items.push(b.text)
      else out.push({ t: 'ul', items: [b.text] })
    } else out.push(b)
  }
  return out
}

export default function LegalPage({ doc, other }: { doc: LegalDoc; other: { href: string; label: string } }) {
  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b border-gray-200">
        <div className="max-w-3xl mx-auto px-4 py-4 flex items-center justify-between gap-4">
          <Link href="/" aria-label="PLNT home">
            <Image src="/images/plnt-logo.svg" alt="PLNT" width={150} height={50} className="h-10 w-auto" priority />
          </Link>
          <Link href={other.href} className="text-sm font-medium text-green-700 hover:text-green-800">
            {other.label}
          </Link>
        </div>
      </header>
      <main className="max-w-3xl mx-auto px-4 py-10">
        <article className="bg-white rounded-xl border border-gray-200 shadow-sm px-6 py-8 sm:px-10 sm:py-10 text-[15px] leading-7 text-gray-700">
          <h1 className="text-2xl font-bold text-gray-900">{doc.title}</h1>
          <p className="mt-1 text-sm text-gray-500">{doc.date}</p>
          {group(doc.blocks).map((b, i) => {
            if (b.t === 'h2')
              return (
                <h2 key={i} className="mt-8 mb-2 text-base font-bold tracking-wide text-gray-900">
                  {b.text}
                </h2>
              )
            if (b.t === 'ul')
              return (
                <ul key={i} className="mt-3 list-disc pl-6 space-y-1.5">
                  {b.items.map((it, j) => (
                    <li key={j}>{linkify(it)}</li>
                  ))}
                </ul>
              )
            if (b.t === 'p')
              return (
                <p key={i} className="mt-3">
                  {b.label && <span className="font-semibold text-gray-900">{b.label} </span>}
                  {linkify(b.text)}
                </p>
              )
            return null
          })}
        </article>
      </main>
    </div>
  )
}

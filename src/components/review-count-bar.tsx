'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, Trash2, Upload } from 'lucide-react'
import { parseCountFile } from '@/lib/share/review-count-file'
import type { ReviewCount } from '@/lib/share/review-count'

// Staff-only strip above the map: switch between the published count and uploaded review counts, and
// upload a new one. Clients never get it (the server decides who is staff and refuses everyone else).

async function gzip(text: string): Promise<Blob> {
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).blob()
}

export default function ReviewCountBar({
  token,
  accessToken,
  editToken,
  flightKey,
  selected,
  onSelect,
}: {
  token: string
  accessToken: string
  editToken: string
  flightKey: string
  selected: ReviewCount | null
  onSelect: (count: ReviewCount | null) => void
}) {
  const [counts, setCounts] = useState<ReviewCount[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [name, setName] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const url = useCallback(
    (extra: Record<string, string> = {}) =>
      `/api/share/${token}/review-counts?${new URLSearchParams({ k: accessToken, e: editToken, flight: flightKey, ...extra })}`,
    [token, accessToken, editToken, flightKey]
  )

  useEffect(() => {
    let cancelled = false
    setCounts([])
    setMessage('')
    fetch(url())
      .then(async (r) => ({ ok: r.ok, body: await r.json() }))
      .then(({ ok, body }) => {
        if (cancelled) return
        if (ok) setCounts(body.counts)
        else setMessage(body.error || 'Could not load review counts.')
      })
      .catch(() => !cancelled && setMessage('Could not load review counts.'))
    return () => {
      cancelled = true
    }
  }, [url])

  const cancelUpload = () => {
    setFile(null)
    if (inputRef.current) inputRef.current.value = ''
  }

  const upload = async () => {
    if (!file || !name.trim()) return
    setBusy(true)
    setMessage('')
    try {
      const { points, merged } = parseCountFile(await file.text())
      const res = await fetch(url({ name: name.trim() }), {
        method: 'POST',
        headers: { 'Content-Type': 'application/gzip' },
        body: await gzip(JSON.stringify(points)),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error || 'Upload failed.')
      setCounts((c) => [body.count, ...c])
      const notes = [
        body.outside > 0 ? `${body.outside.toLocaleString()} plants outside this flight were left out.` : '',
        merged > 0 ? `${merged.toLocaleString()} plants within about 10 cm of another were merged into it.` : '',
      ].filter(Boolean)
      setMessage(notes.join(' '))
      cancelUpload()
      onSelect(body.count)
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Upload failed.')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (count: ReviewCount) => {
    if (!window.confirm(`Delete "${count.name}" and any dots edited on it? This cannot be undone.`)) return
    setBusy(true)
    setMessage('')
    try {
      const res = await fetch(url({ id: count.id }), { method: 'DELETE' })
      if (!res.ok) throw new Error((await res.json()).error || 'Could not delete the count.')
      setCounts((c) => c.filter((x) => x.id !== count.id))
      onSelect(null)
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not delete the count.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={`shrink-0 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-1.5 text-xs border-b ${
        selected ? 'bg-amber-100 border-amber-300 text-amber-950' : 'bg-gray-100 border-gray-200 text-gray-700'
      }`}
      data-testid="review-count-bar"
    >
      <label className="flex items-center gap-1.5 min-w-0">
        <span className="font-medium">Staff view</span>
        <select
          value={selected?.id ?? ''}
          onChange={(e) => onSelect(counts.find((c) => c.id === e.target.value) ?? null)}
          aria-label="Count shown on the map"
          className="max-w-[16rem] truncate rounded border border-gray-300 bg-white px-1.5 py-1 text-gray-900"
        >
          <option value="">Published count</option>
          {counts.map((c) => (
            <option key={c.id} value={c.id}>
              Review: {c.name} ({c.plantCount.toLocaleString()})
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <span className="min-w-0">
          Uploaded by {selected.uploadedBy}, {new Date(selected.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. Not
          published; clients can’t see it.
        </span>
      )}
      {selected?.canDelete && (
        <button onClick={() => remove(selected)} disabled={busy} className="flex items-center gap-1 underline disabled:opacity-50">
          <Trash2 className="h-3 w-3" /> Delete
        </button>
      )}

      <input
        ref={inputRef}
        type="file"
        accept=".geojson,.json,application/geo+json,application/json"
        className="hidden"
        aria-label="Count file"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null
          setFile(f)
          setMessage('')
          if (f) setName(f.name.replace(/\.(geo)?json$/i, '').slice(0, 80))
        }}
      />
      {file ? (
        <span className="flex items-center gap-1.5">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && upload()}
            maxLength={80}
            aria-label="Name for this count"
            className="w-48 rounded border border-gray-300 bg-white px-1.5 py-1 text-gray-900"
          />
          <button
            onClick={upload}
            disabled={busy || !name.trim()}
            className="rounded bg-[#0f2e1d] px-2 py-1 font-medium text-white disabled:opacity-50"
          >
            {busy ? 'Uploading…' : 'Upload for review'}
          </button>
          <button onClick={cancelUpload} disabled={busy} className="underline">
            Cancel
          </button>
        </span>
      ) : (
        <button
          onClick={() => inputRef.current?.click()}
          disabled={busy}
          className="flex items-center gap-1 rounded border border-gray-400 bg-white px-2 py-1 font-medium text-gray-800 hover:bg-gray-50"
        >
          <Upload className="h-3 w-3" /> Upload a count
        </button>
      )}
      {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
      {message && <span className="text-red-700">{message}</span>}
    </div>
  )
}

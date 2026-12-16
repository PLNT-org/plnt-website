'use client'

import { useCallback, useEffect, useState } from 'react'
import { authFetch } from '@/lib/auth/auth-fetch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { RefreshCw } from 'lucide-react'
import { ShareEditLog, type EditRow } from '@/components/share-edit-log'

export default function ShareEditsPage() {
  const [rows, setRows] = useState<EditRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [days, setDays] = useState(30)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await authFetch(`/api/admin/share-edits?days=${days}`)
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || 'Failed to load the edit log')
      setRows(json.rows || [])
    } catch (err) {
      setRows([])
      setError(err instanceof Error ? err.message : 'Something went wrong')
    } finally {
      setLoading(false)
    }
  }, [days])

  useEffect(() => {
    load()
  }, [load])

  const q = filter.trim().toLowerCase()
  const shown = q ? rows.filter((r) => [r.email, r.link, r.map].some((v) => (v || '').toLowerCase().includes(q))) : rows

  return (
    <div className="p-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Plant edits</h1>
          <p className="mt-1 text-sm text-gray-500">Who added and deleted plants on client links, and how many.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            aria-label="Time period"
            className="h-10 rounded-md border border-input bg-white px-3 text-sm"
          >
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={0}>All time</option>
          </select>
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter by person, link or map"
            className="w-64"
          />
          <Button variant="outline" size="sm" onClick={load} disabled={loading} aria-label="Refresh">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </Button>
        </div>
      </div>

      {error ? (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>
      ) : loading ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="text-sm text-gray-500">{rows.length ? 'Nothing matches that filter.' : 'No edits in this period.'}</p>
      ) : (
        <ShareEditLog rows={shown} />
      )}
    </div>
  )
}

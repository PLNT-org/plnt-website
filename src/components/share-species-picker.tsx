'use client'

import { useState } from 'react'
import { Check } from 'lucide-react'

interface Pick {
  species: string
  by: string
}

interface Props {
  box: { label: string; botanical: string; candidates?: string[]; picked?: boolean; named_by?: string }
  list?: string[] // the grower's own list, offered while typing another name
  token: string
  pickToken?: string // absent = this viewer may look but not choose
  viewerEmail?: string
  onPicked: (pick: Pick | null) => void
}

// On a species box's card: the likeliest plants, one click to choose. The choice saves at once and
// becomes the box's name everywhere on the link.
export function SpeciesPicker({ box, list, token, pickToken, viewerEmail, onPicked }: Props) {
  const [open, setOpen] = useState(!box.picked)
  const [typing, setTyping] = useState(false)
  const [other, setOther] = useState('')
  const [saving, setSaving] = useState<string | null>(null)
  const [error, setError] = useState('')

  const by = box.named_by && box.named_by === viewerEmail?.trim().toLowerCase() ? 'you' : box.named_by
  const chosen = box.picked && (
    <div className="flex items-center gap-1.5 text-[13px] text-[#144733]" data-testid="species-chosen">
      <Check className="h-4 w-4 shrink-0" />
      <span className="min-w-0 break-words">Confirmed by {by}</span>
      {pickToken && !open && (
        <button onClick={() => setOpen(true)} className="ml-auto min-h-[36px] font-semibold hover:underline">
          Change
        </button>
      )}
    </div>
  )
  if (!pickToken || !box.candidates?.length) return chosen ? <div className="px-4 mt-1">{chosen}</div> : null

  const save = async (species: string | null) => {
    setSaving(species ?? '')
    setError('')
    try {
      const res = await fetch(`/api/share/${token}/species-picks?p=${encodeURIComponent(pickToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: box.label, species }),
      })
      const body = await res.json()
      if (!res.ok) {
        setError(body.error || 'Could not save. Please try again.')
        return
      }
      onPicked(body.pick)
      setTyping(false)
      setOther('')
      setOpen(!body.pick)
    } catch {
      setError('Could not save. Check your connection and try again.')
    } finally {
      setSaving(null)
    }
  }
  const typed = other.trim()

  return (
    <div className="px-4 mt-1">
      {chosen}
      {open && (
        <div className="mt-2" data-testid="species-picker">
          <div className="text-[13px] font-semibold text-gray-900">Which plant is this?</div>
          <div className="text-[12px] text-gray-500">Most likely first. Click one to confirm it.</div>
          <div className="mt-2 flex flex-col gap-1.5">
            {box.candidates.map((name) => {
              const on = !!box.picked && box.botanical === name
              return (
                <button
                  key={name}
                  onClick={() => (on ? setOpen(false) : save(name))}
                  disabled={saving !== null}
                  aria-pressed={on}
                  className={`flex min-h-[44px] items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm font-medium disabled:opacity-60 ${
                    on ? 'border-[#144733] bg-[#144733] text-white' : 'border-gray-300 text-gray-900 hover:border-[#144733] hover:bg-[#eef5ef]'
                  }`}
                >
                  {name}
                  {on && <Check className="h-4 w-4 shrink-0" />}
                  {saving === name && <span className="text-xs text-gray-500">Saving…</span>}
                </button>
              )
            })}
            {typing ? (
              <form
                className="flex gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (typed) save(typed)
                }}
              >
                <input
                  autoFocus
                  value={other}
                  onChange={(e) => setOther(e.target.value)}
                  list="plnt-species-picker"
                  maxLength={200}
                  autoComplete="off"
                  aria-label="Plant name"
                  placeholder="Plant name"
                  className="min-h-[44px] min-w-0 flex-1 rounded-md border border-gray-300 px-3 text-base sm:text-sm"
                />
                <button
                  type="submit"
                  disabled={!typed || saving !== null}
                  className="rounded-md bg-[#144733] px-3 text-sm font-semibold text-white disabled:opacity-40"
                >
                  Save
                </button>
                <datalist id="plnt-species-picker">
                  {(list ?? []).map((n) => (
                    <option key={n} value={n} />
                  ))}
                </datalist>
              </form>
            ) : (
              <button
                onClick={() => setTyping(true)}
                className="min-h-[36px] self-start text-[13px] font-semibold text-[#144733] hover:underline"
              >
                None of these
              </button>
            )}
          </div>
          {box.picked && (
            <div className="mt-1 flex gap-4 text-[13px]">
              <button onClick={() => setOpen(false)} className="min-h-[36px] font-semibold text-[#144733] hover:underline">
                Keep this name
              </button>
              <button onClick={() => save(null)} disabled={saving !== null} className="min-h-[36px] text-gray-600 hover:underline">
                Remove my choice
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <div role="alert" className="mt-2 text-[13px] text-red-700">
          {error}
        </div>
      )}
    </div>
  )
}

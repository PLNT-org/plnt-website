import { format } from 'date-fns'

// One hour of one person's edits on one map, from /api/admin/share-edits.
export interface EditRow {
  email: string | null
  share_id: string
  link: string
  flight_key: string
  map: string
  added: number
  deleted: number
  undone_adds: number
  undone_deletes: number
  first_at: string
  last_at: string
}

// Sum rows that share a key, keeping the widest time span. Rows arrive newest first and stay so.
export function groupEdits(rows: EditRow[], key: (r: EditRow) => string): EditRow[] {
  const out = new Map<string, EditRow>()
  for (const r of rows) {
    const g = out.get(key(r))
    if (!g) {
      out.set(key(r), { ...r })
      continue
    }
    g.added += r.added
    g.deleted += r.deleted
    g.undone_adds += r.undone_adds
    g.undone_deletes += r.undone_deletes
    if (r.first_at < g.first_at) g.first_at = r.first_at
    if (r.last_at > g.last_at) g.last_at = r.last_at
  }
  return Array.from(out.values())
}

const day = (iso: string) => format(new Date(iso), 'yyyy-MM-dd')
const time = (iso: string) => format(new Date(iso), 'h:mm a')
const change = (r: EditRow) => r.added - r.deleted - r.undone_adds + r.undone_deletes
const signed = (n: number) => (n > 0 ? `+${n.toLocaleString()}` : n < 0 ? `−${Math.abs(n).toLocaleString()}` : '0')

const TH = 'px-3 py-2 text-left font-medium'
const THR = 'whitespace-nowrap px-3 py-2 text-right font-medium'
const TD = 'px-3 py-2 text-gray-700'
const NUM = 'whitespace-nowrap px-3 py-2 text-right tabular-nums'

function Counts({ r }: { r: EditRow }) {
  const undone = r.undone_adds + r.undone_deletes
  const dash = <span className="text-gray-300">—</span>
  return (
    <>
      <td className={`${NUM} text-green-700`}>{r.added ? r.added.toLocaleString() : dash}</td>
      <td className={`${NUM} text-red-700`}>{r.deleted ? r.deleted.toLocaleString() : dash}</td>
      <td
        className={`${NUM} text-gray-500`}
        title={undone ? `${r.undone_adds} added plants taken back out, ${r.undone_deletes} deleted dots put back` : undefined}
      >
        {undone ? undone.toLocaleString() : dash}
      </td>
      <td className={`${NUM} font-medium text-gray-900`}>{signed(change(r))}</td>
    </>
  )
}

const CountHeads = () => (
  <>
    <th className={THR}>Added</th>
    <th className={THR}>Deleted</th>
    <th className={THR}>Undone</th>
    <th className={THR}>Change to count</th>
  </>
)

export function ShareEditLog({ rows }: { rows: EditRow[] }) {
  const people = groupEdits(rows, (r) => r.email ?? '')
  const daily = groupEdits(rows, (r) => [day(r.last_at), r.email ?? '', r.share_id, r.flight_key].join('|'))
  const who = (r: EditRow) => r.email || <span className="text-gray-400">Unknown</span>
  return (
    <div className="space-y-8">
      <section>
        <h2 className="mb-2 text-base font-semibold text-gray-900">By person</h2>
        <div className="overflow-x-auto rounded-lg border border-gray-200">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th className={TH}>Person</th>
                <CountHeads />
                <th className={TH}>Last edit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {people.map((r) => (
                <tr key={r.email ?? ''}>
                  <td className="px-3 py-2 text-gray-900">{who(r)}</td>
                  <Counts r={r} />
                  <td className={`${TD} whitespace-nowrap`}>{format(new Date(r.last_at), 'MMM d, yyyy, h:mm a')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="mb-2 text-base font-semibold text-gray-900">Day by day</h2>
        <div className="overflow-x-auto rounded-lg border border-gray-200">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th className={TH}>Date</th>
                <th className={TH}>Person</th>
                <th className={TH}>Link</th>
                <th className={TH}>Map</th>
                <CountHeads />
                <th className={TH}>Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {daily.map((r) => (
                <tr key={[day(r.last_at), r.email, r.share_id, r.flight_key].join('|')} className="hover:bg-gray-50">
                  <td className={`${TD} whitespace-nowrap`}>{format(new Date(r.last_at), 'MMM d, yyyy')}</td>
                  <td className="px-3 py-2 text-gray-900">{who(r)}</td>
                  <td className={`${TD} min-w-[11rem]`}>{r.link}</td>
                  <td className={`${TD} min-w-[11rem]`}>{r.map}</td>
                  <Counts r={r} />
                  <td className={`${TD} whitespace-nowrap`}>
                    {time(r.first_at) === time(r.last_at) ? time(r.last_at) : `${time(r.first_at)} – ${time(r.last_at)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}

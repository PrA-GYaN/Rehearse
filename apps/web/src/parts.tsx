import { useWindowVirtualizer } from '@tanstack/react-virtual'
import { memo, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useOutletContext } from 'react-router'
import { ApiError, type Cause, type Difference, type Filters, type Rehearsal, useRows } from './api.ts'

export const number = (n: number) => n.toLocaleString('en')
export const plural = (n: number, what: string) => `${number(n)} ${what}${n === 1 ? '' : 's'}`

export const Loading = ({ what }: { what: string }) => <p role="status" className="quiet">Loading {what}…</p>

export function Problem({ error, retry }: { error: Error; retry: () => unknown }) {
  const gone = error instanceof ApiError && error.status === 404
  return (
    <div role="alert" className="box">
      <h1>{gone ? 'Not found' : 'This could not be loaded'}</h1>
      <p>{gone ? 'This report has no such page. It may belong to another project, or the results were deleted.' : error.message}</p>
      {!gone && <button type="button" onClick={() => void retry()}>Try again</button>}
    </div>
  )
}

export const useRehearsal = () => useOutletContext<Rehearsal>()
export const useTitle = (title: string) => useEffect(() => { document.title = `${title} - Rehearse` }, [title])

export const KINDS: Record<Cause['kind'], string> = {
  'different-data': 'Different data', 'different-query': 'Different query', 'missing-or-extra': 'Missing or extra step',
  'different-result': 'Same data, different result', unknown: 'Cause unknown',
}

const show = (v: unknown) => (v === undefined ? 'nothing' : JSON.stringify(v))
/** Words and signs, never colour alone. */
export const Change = ({ d }: { d: Difference }) => (
  <span className="change">
    <code>{d.path}</code>{' '}
    {d.kind === 'missing' ? <>is missing, was <code className="old">{show(d.base)}</code></>
      : d.kind === 'added' ? <>is new: <code className="new">{show(d.candidate)}</code></>
      : <><code className="old">{show(d.base)}</code> became <code className="new">{show(d.candidate)}</code></>}
  </span>
)

export function Where({ cause }: { cause: Cause }) {
  const place = cause.at ?? cause.after
  const line = cause.line
  if (!place && !line) return null
  return (
    <dl className="where">
      {line && <div><dt>First line that is different</dt><dd>
        {line.candidate !== null ? <code>{line.file}:{line.candidate}</code> : <><code>{line.file}:{line.base}</code> in the old version</>}
        {line.base === null ? ', which the old version does not have or run' : line.candidate === null ? ', which the new version does not have or run' : line.base !== line.candidate && `, line ${line.base} in the old version`}
      </dd></div>}
      {line?.values && <div><dt>Its value</dt><dd><Change d={{ path: line.name ?? 'value', kind: 'changed', ...line.values }} /></dd></div>}
      {place && <><div><dt>{cause.at ? 'First step that is different' : 'Last step that was the same'}</dt><dd><code>{place.what}</code></dd></div>
      <div><dt>Line in the old version</dt><dd>{place.base ? <code>{place.base}</code> : 'Not there'}</dd></div>
      <div><dt>Line in the new version</dt><dd>{place.candidate ? <code>{place.candidate}</code> : 'Not there'}</dd></div></>}
    </dl>
  )
}

/** Waits until typing stops, so a search doesn't ask the server for every letter. */
export function useSettled<T>(value: T, ms = 200): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => { const t = setTimeout(() => setSettled(value), ms); return () => clearTimeout(t) }, [value, ms])
  return settled
}

/** Scrolling moves rows but doesn't change them, so a row is only drawn again when its data is new. */
const Item = memo(({ item, draw }: { item: unknown; draw: (item: any) => ReactNode }) => (item === undefined ? <span className="quiet">Loading…</span> : draw(item)), (a, b) => a.item === b.item)

interface ListProps<T> { path: string; filters?: Filters; total: number; label: string; children: (item: T) => ReactNode }
/** A list of any length. Only the rows on the screen exist in the page, and only their data is loaded. */
export function LongList<T>({ path, filters = {}, total, label, children }: ListProps<T>) {
  const list = useRef<HTMLUListElement>(null)
  const [top, setTop] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: what is above the list can change with its contents
  useLayoutEffect(() => { setTop(list.current ? list.current.getBoundingClientRect().top + window.scrollY : 0) }, [total])
  const rows = useWindowVirtualizer({ count: total, estimateSize: () => 45, overscan: 12, scrollMargin: top })
  const items = rows.getVirtualItems()
  const { row, error, retry } = useRows<T>(path, filters, items[0]?.index ?? 0, items.at(-1)?.index ?? 0)
  if (error) return <Problem error={error} retry={retry} />
  return (
    <ul ref={list} aria-label={label} className="long" style={{ height: rows.getTotalSize() }}>
      {items.map(({ index, key, start }) => (
        <li key={key} ref={rows.measureElement} data-index={index} aria-setsize={total} aria-posinset={index + 1} style={{ transform: `translateY(${start - top}px)` }}>
          <Item item={row(index)} draw={children} />
        </li>
      ))}
    </ul>
  )
}

import { useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { type Difference, type Filters, type Finding, type Ignored, type Rehearsal, type Request, type RequestPage as RequestData, useApi } from './api.ts'
import { Change, KINDS, Loading, LongList, number, Problem, plural, useSettled, useRehearsal, useTitle, Where } from './parts.tsx'
import { SideBySide } from './side-by-side.tsx'
import { Warnings } from './warnings.tsx'

type Page<T> = { total: number; items: T[] }
const when = (iso: string) => new Date(iso).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })

export function NotFound() {
  useTitle('Not found')
  return <><h1>Not found</h1><p>There is no page at this address. <Link to="/">See all rehearsals</Link></p></>
}

const outcome = (r: Omit<Rehearsal, 'summary' | 'findingCount'>) =>
  r.status === 'failed' ? 'Failed' : r.status === 'running' ? 'Not finished' : r.changed ? `${plural(r.changed, 'request')} changed` : r.reliable ? 'No request changed' : 'Unreliable'

export function RehearsalsPage() {
  useTitle('Rehearsals')
  const { data, error, refetch } = useApi<Page<Rehearsal>>('/rehearsals', { limit: 1 })
  if (error) return <Problem error={error} retry={refetch} />
  if (!data) return <Loading what="your rehearsals" />
  return (
    <>
      <h1>Rehearsals</h1>
      {data.total === 0 ? <div className="box"><p>There are no rehearsals yet. Record some requests, then compare two versions:</p><pre>rehearse run --recording checkout --base main --candidate my-branch</pre></div> : (
        <LongList<Rehearsal> path="/rehearsals" total={data.total} label="Rehearsals, newest first">
          {r => <Link className="row" to={`/rehearsals/${r.id}`}><span className="no">{r.id}</span><span className="main"><b>{r.candidate}</b> against {r.base}</span><span>{outcome(r)}</span><span className="quiet">{when(r.startedAt)}</span></Link>}
        </LongList>
      )}
    </>
  )
}

/** The result in one sentence. */
function verdict(r: Rehearsal) {
  if (r.summary?.candidateStopped) return `The new version stopped at request ${r.summary.candidateStopped.request}`
  if (r.changed) return `${number(r.changed)} of ${plural(r.replayed ?? 0, 'request')} changed`
  if (r.findingCount) return 'No answer changed, but the versions did different things'
  return r.reliable ? 'Nothing changed' : 'These results can’t be trusted'
}

export function SummaryPage() {
  const r = useRehearsal()
  const s = r.summary
  useTitle(verdict(r))
  const [search, setSearch] = useSearchParams()
  const [text, setText] = useState(search.get('search') ?? '')
  const kind = search.get('kind') ?? ''
  const { data, error, refetch } = useApi<Page<Finding>>(`/rehearsals/${r.id}/findings`, { kind, search: useSettled(text), limit: 500 })
  const percent = Math.floor((r.fidelity ?? 0) * 100)
  return (
    <>
      <h1>{verdict(r)}</h1>
      {!r.reliable && <p className="box warning"><b>Be careful with this result.</b> Only {percent}% of requests gave the recorded answer when the old version was replayed, so both versions may be failing in the same way.</p>}
      {s?.candidateStopped && <pre className="box">{s.candidateStopped.reason}</pre>}
      <dl className="figures">
        <div><dt>Requests replayed</dt><dd>{number(r.replayed ?? 0)} <small>of {number(r.total ?? 0)}</small></dd></div>
        <div><dt>Requests changed</dt><dd>{number(r.changed ?? 0)}</dd></div>
        <div><dt>Database differences</dt><dd>{s?.databaseCompared ? number(s.databaseDifferences) : 'Not compared'}</dd></div>
        <div><dt>Old version repeated the recording</dt><dd>{percent}%</dd></div>
      </dl>
      {s && <Warnings rehearsal={r.id} summary={s} />}
      <section aria-labelledby="findings">
        <h2 id="findings">Findings</h2>
        {r.findingCount > 0 && (
          <search className="filters" aria-label="Findings">
            <label>Search <input type="search" value={text} onChange={e => setText(e.target.value)} placeholder="Field, route or query" /></label>
            <label>Cause <select value={kind} onChange={e => setSearch(e.target.value ? { kind: e.target.value } : {}, { replace: true })}>
              <option value="">All</option>{Object.entries(KINDS).map(([k, name]) => <option key={k} value={k}>{name}</option>)}
            </select></label>
          </search>
        )}
        {error ? <Problem error={error} retry={refetch} /> : !data ? <Loading what="the findings" />
          : r.findingCount === 0 ? <p>{r.reliable ? 'Both versions behaved the same for every request.' : 'No differences were found, but that means little when the old version fails too.'}</p>
          : data.total === 0 ? <p role="status">No finding matches. <button type="button" onClick={() => { setText(''); setSearch({}, { replace: true }) }}>Clear the filters</button></p>
          : <ol className="findings">{data.items.map(f => <li key={f.id}><FindingCard rehearsal={r.id} finding={f} /></li>)}</ol>}
      </section>
      {s?.schemaChanges.length ? <section aria-labelledby="schema"><h2 id="schema">Changes to the database structure</h2><p>Made by a migration, and not counted as differences.</p><ul>{s.schemaChanges.map(c => <li key={c}><code>{c}</code></li>)}</ul></section> : null}
      {s?.unstable?.length ? <section aria-labelledby="unstable"><h2 id="unstable">Also changes without your change</h2><p>These fields differed when the old version was replayed twice, so the new version may not be the cause.</p><ul>{s.unstable.map(u => <li key={u}><code>{u}</code></li>)}</ul></section> : null}
      {s?.unfinished ? <p>Jobs from {plural(s.unfinished, 'request')} did not finish in time, also in the old version.</p> : null}
    </>
  )
}

const affected = (f: Finding) => (f.requestCount || f.knockOnCount ? plural(f.requestCount, 'request') : 'Final database only')
function FindingCard({ rehearsal, finding: f }: { rehearsal: number; finding: Finding }) {
  const fields = f.changes.slice(0, 3)
  return (
    <article className="finding">
      <h3><Link to={`/rehearsals/${rehearsal}/findings/${f.id}`}>{KINDS[f.kind]}</Link></h3>
      <p className="count">{affected(f)}{f.knockOnCount ? <span className="quiet">, and {number(f.knockOnCount)} that failed because of them</span> : null}</p>
      <p>{f.cause.text}</p>
      <ul className="fields">{fields.map(c => <li key={`${c.route}${c.field}${c.kind}`}>{c.route} <code>{c.field}</code></li>)}{f.changes.length > 3 && <li className="quiet">and {plural(f.changes.length - 3, 'more field')}</li>}</ul>
    </article>
  )
}

const HOW = { changed: 'Changed', missing: 'Missing', added: 'New' }
export function FindingPage() {
  const r = useRehearsal()
  const { finding } = useParams()
  const { data: f, error, refetch } = useApi<Finding & { rehearsalId: number }>(`/findings/${finding}`)
  const examples = useApi<Page<Difference & { requestNo: number }>>(`/findings/${finding}/differences`, { limit: 5 })
  useTitle(f ? KINDS[f.kind] : 'Finding')
  if (error) return <Problem error={error} retry={refetch} />
  if (!f) return <Loading what="the finding" />
  if (f.rehearsalId !== r.id) return <NotFound />
  const all = f.requestCount + f.knockOnCount
  return (
    <>
      <h1>{KINDS[f.kind]}</h1>
      <p className="lead">{f.cause.text}</p>
      <Where cause={f.cause} />
      {f.example !== null && <p><Link className="button" to={`/rehearsals/${r.id}/requests/${f.example}`}>See the simplest example, request {f.example}</Link></p>}
      <section aria-labelledby="what">
        <h2 id="what">What changed</h2>
        <div className="scroll"><table><thead><tr><th scope="col">Route</th><th scope="col">Field</th><th scope="col">How</th><th scope="col" className="amount">Times</th></tr></thead>
          <tbody>{f.changes.map(c => <tr key={`${c.route}${c.field}${c.kind}`}><td>{c.route}</td><td><code>{c.field}</code></td><td>{HOW[c.kind]}</td><td className="amount">{number(c.count)}</td></tr>)}</tbody></table></div>
        {examples.data?.items.length ? <><h3>For example</h3><ul>{examples.data.items.map(d => <li key={`${d.requestNo} ${d.path}`}><Link to={`/rehearsals/${r.id}/requests/${d.requestNo}`}>Request {d.requestNo}</Link>: <Change d={d} /></li>)}</ul></> : null}
      </section>
      <section aria-labelledby="requests">
        <h2 id="requests">Affected requests</h2>
        {all === 0 ? <p>No answer changed. Only the <Link to={`/rehearsals/${r.id}/database`}>final database</Link> is different.</p>
          : <LongList<Request> path={`/rehearsals/${r.id}/requests`} filters={{ finding: f.id }} total={all} label="Affected requests">{q => <RequestRow rehearsal={r.id} request={q} />}</LongList>}
      </section>
    </>
  )
}

const RequestRow = ({ rehearsal, request: q }: { rehearsal: number; request: Request }) => (
  <Link className="row" to={`/rehearsals/${rehearsal}/requests/${q.no}`}>
    <span className="no">{q.no}</span><span className="main"><b>{q.method}</b> {q.url}</span>
    <span className={q.changed ? 'state' : 'quiet'}>{q.knockOn ? 'Failed because of an earlier one' : q.changed ? 'Changed' : 'Same'}</span>
  </Link>
)

export function RequestsPage() {
  const r = useRehearsal()
  useTitle('Requests')
  const [search, setSearch] = useSearchParams()
  const [text, setText] = useState(search.get('search') ?? '')
  const changed = search.get('show') === 'all' ? undefined : search.get('show') === 'same' ? false : r.changed ? true : undefined
  const filters: Filters = { search: useSettled(text), ...(changed === undefined ? {} : { changed }) }
  const { data, error, refetch } = useApi<Page<Request>>(`/rehearsals/${r.id}/requests`, { ...filters, limit: 1 })
  return (
    <>
      <h1>Requests</h1>
      <search className="filters" aria-label="Requests">
        <label>Search <input type="search" value={text} onChange={e => setText(e.target.value)} placeholder="Method or address" /></label>
        <label>Show <select value={changed === undefined ? 'all' : changed ? 'changed' : 'same'} onChange={e => setSearch({ show: e.target.value }, { replace: true })}>
          <option value="changed">Changed</option><option value="same">Same</option><option value="all">All</option>
        </select></label>
        <output>{data ? plural(data.total, 'request') : ''}</output>
      </search>
      {error ? <Problem error={error} retry={refetch} /> : !data ? <Loading what="the requests" />
        : data.total === 0 ? <p>No request matches.</p>
        : <LongList<Request> path={`/rehearsals/${r.id}/requests`} filters={filters} total={data.total} label="Requests">{q => <RequestRow rehearsal={r.id} request={q} />}</LongList>}
    </>
  )
}

export function RequestPage() {
  const r = useRehearsal()
  const { no } = useParams()
  const { data: q, error, refetch } = useApi<RequestData>(`/rehearsals/${r.id}/requests/${no}`)
  useTitle(q ? `${q.method} ${q.url}` : 'Request')
  if (error) return <Problem error={error} retry={refetch} />
  if (!q) return <Loading what="the request" />
  return (
    <>
      <h1 className="request"><small>Request {q.no}</small> {q.method} {q.url}</h1>
      {!q.changed ? <p>Both versions gave the same answer.{q.details ? ' Its steps are kept because a finding or a warning refers to it.' : ' Details are only kept for requests that changed.'}</p> : (
        <section aria-labelledby="why">
          <h2 id="why">{q.knockOn ? 'Why it failed' : 'Why it changed'}</h2>
          {q.knockOn && <p>It uses something that an earlier request should have created, but that one failed.</p>}
          {q.cause && <><p>{q.cause.text}</p><p><Link to={`/rehearsals/${r.id}/findings/${q.findingId}`}>See everything with this cause</Link>
            {q.cause.at && q.cause.at.request !== q.no && <>{' or '}<Link to={`/rehearsals/${r.id}/requests/${q.cause.at.request}`}>request {q.cause.at.request}, where it started</Link></>}</p></>}
          <h3>{plural(q.differences.length, 'difference')}</h3>
          <ul className="differences">{q.differences.slice(0, 50).map(d => <li key={`${d.kind} ${d.path}`}><Change d={d} /></li>)}{q.differences.length > 50 && <li className="quiet">and {number(q.differences.length - 50)} more, marked below</li>}</ul>
        </section>
      )}
      {q.details && <SideBySide details={q.details} differences={q.differences} />}
    </>
  )
}

export function DatabasePage() {
  const r = useRehearsal()
  useTitle('Database')
  const path = `/rehearsals/${r.id}/database`
  const { data, error, refetch } = useApi<Page<Difference>>(path, { limit: 1 })
  if (error) return <Problem error={error} retry={refetch} />
  if (!data) return <Loading what="the database differences" />
  return (
    <>
      <h1>Final database</h1>
      <p>What was different in the database after all requests, and in calls made outside any request.</p>
      {!r.summary?.databaseCompared && <p>The final databases were not compared.</p>}
      {data.total === 0 ? <p>No differences.</p> : <LongList<Difference> path={path} total={data.total} label="Database differences">{d => <div className="row"><Change d={d} /></div>}</LongList>}
    </>
  )
}

export function IgnoredPage() {
  const r = useRehearsal()
  useTitle('Ignored')
  const { data, error, refetch } = useApi<{ items: Ignored[] }>(`/rehearsals/${r.id}/ignored`)
  if (error) return <Problem error={error} retry={refetch} />
  if (!data) return <Loading what="the ignored fields" />
  return (
    <>
      <h1>Ignored</h1>
      <p>Values that were different, but don’t count. Check that nothing important is here.</p>
      {data.items.length === 0 ? <p>Nothing was ignored.</p> : (
        <div className="scroll"><table><thead><tr><th scope="col">Route</th><th scope="col">Field</th><th scope="col">Reason</th><th scope="col" className="amount">Times</th></tr></thead>
          <tbody>{data.items.map(i => <tr key={`${i.route}${i.field}${i.reason}`}><td>{i.route}</td><td><code>{i.field}</code></td><td>{i.reason}</td><td className="amount">{number(i.count)}</td></tr>)}</tbody></table></div>
      )}
    </>
  )
}

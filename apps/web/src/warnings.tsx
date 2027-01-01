import type { Summary } from '@rehearse/results'
import { Link } from 'react-router'
import { number, plural } from './parts.tsx'

const Files = ({ files }: { files: string[] }) => <ul>{files.map(f => <li key={f}><code>{f}</code></li>)}</ul>

/** What the user should know even when every answer was the same. */
export function Warnings({ rehearsal, summary: { coverage, extraQueries = [], candidateStopped } }: { rehearsal: number; summary: Summary }) {
  const missed = coverage?.notRun.reduce((n, r) => n + r.lines, 0) ?? 0
  const unknown = coverage === null && !candidateStopped
  if (!missed && !coverage?.notLoaded.length && !coverage?.notChecked.length && !extraQueries.length && !unknown) return null
  return (
    <section aria-labelledby="warnings">
      <h2 id="warnings">Warnings</h2>
      {coverage && missed > 0 && (
        <div className="box warning">
          <h3>{number(missed)} of {plural(coverage.changed, 'changed line')} never ran</h3>
          <p>No recorded request reached {missed === 1 ? 'it' : 'them'}, so this rehearsal can’t say whether {missed === 1 ? 'it works' : 'they work'}. Record requests that use this code, then run it again.</p>
          <ul>{coverage.notRun.map(r => <li key={`${r.version}${r.file}${r.from}`}><code>{r.file}:{r.from}{r.to > r.from && `-${r.to}`}</code>{r.name && <> in <code>{r.name}</code></>}{r.version === 'base' && ', removed'}</li>)}</ul>
        </div>
      )}
      {coverage && coverage.notLoaded.length > 0 && <div className="box warning"><h3>Changed files that the app never loaded</h3><p>They were not tested.</p><Files files={coverage.notLoaded} /></div>}
      {extraQueries.map(q => (
        <div className="box warning" key={`${q.route}${q.query}`}>
          <h3>{q.route} now makes up to {number(q.total)} queries instead of {number(q.totalBefore)}</h3>
          <p>This one ran {number(q.times)} times in <Link to={`/rehearsals/${rehearsal}/requests/${q.example}`}>request {q.example}</Link>{q.location && <>, at <code>{q.location}</code></>}. It happened in {plural(q.requests, 'request')}.</p>
          <pre>{q.query}</pre>
        </div>
      ))}
      {coverage && coverage.notChecked.length > 0 && <><p>These changed files were compiled or bundled before they ran, so their lines could not be checked:</p><Files files={coverage.notChecked} /></>}
      {unknown && <p>Which of the changed lines ran could not be measured.</p>}
    </section>
  )
}

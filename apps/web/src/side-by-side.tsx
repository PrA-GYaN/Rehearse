import { useState } from 'react'
import type { Details, Difference, Step } from './api.ts'
import { type Block, diffRows, fold, type State } from './diff.ts'
import { plural } from './parts.tsx'

const SIGN: Record<State, [string, string]> = { same: ['', ''], changed: ['≠', 'changed'], missing: ['−', 'missing in the new version'], added: ['+', 'new'] }

export function SideBySide({ details, differences }: { details: Details; differences: Difference[] }) {
  const { base, candidate, steps, requestBody } = details
  // Without a different step, the answer is the first thing that is different.
  const answerFirst = differences.length > 0 && !steps.some(s => s.first)
  return (
    <>
      <section aria-labelledby="steps">
        <h2 id="steps">Queries and calls</h2>
        {steps.length === 0 ? <p>This request made no queries or calls.</p> : <ol className="steps">{steps.map((s, i) => <StepRow key={i} step={s} />)}</ol>}
      </section>
      <section aria-labelledby="answer">
        <h2 id="answer">Answer {answerFirst && <span className="first">First difference</span>}</h2>
        <p>Status <b className="old">{base.status}</b> in the old version, <b className="new">{candidate.status}</b> in the new one.</p>
        <Json base={base.body} candidate={candidate.body} differences={differences} label="Answer" />
      </section>
      {requestBody !== '' && requestBody !== null && <section><details><summary>What was sent</summary><pre className="box">{JSON.stringify(requestBody, null, 2)}</pre></details></section>}
    </>
  )
}

/** A table, so that a screen reader can say which version a line belongs to. */
function Json({ base, candidate, differences, label }: { base: unknown; candidate: unknown; differences: Difference[]; label: string }) {
  const blocks = fold(diffRows(base, candidate, differences))
  return (
    <div className="scroll">
      <table className="json"><caption className="hidden">{label}, side by side</caption>
        <thead><tr><th scope="col"><span className="hidden">Difference</span></th><th scope="col" className="old">Old version</th><th scope="col" className="new">New version</th></tr></thead>
        {blocks.map((b, i) => <Lines key={i} block={b} />)}
      </table>
    </div>
  )
}

function Lines({ block }: { block: Block }) {
  const [open, setOpen] = useState(!block.hidden)
  if (!open) return <tbody><tr><td /><td colSpan={2}><button type="button" onClick={() => setOpen(true)}>Show {plural(block.rows.length, 'line')} without differences</button></td></tr></tbody>
  return (
    <tbody>{block.rows.map((r, i) => (
      <tr key={i} className={r.state}>
        <td className="sign"><span aria-hidden="true">{SIGN[r.state][0]}</span><span className="hidden">{SIGN[r.state][1]}</span></td>
        {(['base', 'candidate'] as const).map(side => <td key={side}><code data-depth={Math.min(r.depth, 8)}>{r[side]}</code></td>)}
      </tr>
    ))}</tbody>
  )
}

const summaryOf = (s: Step) => {
  if (!s.base) return 'Only in the new version'
  if (!s.candidate) return 'Only in the old version'
  if (!s.different) return s.base.text === s.candidate.text ? 'Same' : 'Written differently, same result'
  return s.base.text !== s.candidate.text ? 'Query changed' : JSON.stringify(s.base.input) !== JSON.stringify(s.candidate.input) ? 'Other values sent' : 'Other rows found'
}

function StepRow({ step: s }: { step: Step }) {
  const side = s.candidate ?? s.base
  const sameText = s.base?.text === s.candidate?.text
  return (
    <li className={s.first ? 'step is-first' : 'step'}>
      <details open={s.first}>
        <summary>
          {s.first && <span className="first">First difference</span>}
          <span className={s.different ? 'state' : 'quiet'}>{summaryOf(s)}</span>
          <code>{side?.text}</code>
        </summary>
        <div className="sides">
          {([['Old version', 'old', s.base], ['New version', 'new', s.candidate]] as const).map(([name, tone, x]) => (
            <div key={name}>
              <h3 className={tone}>{name}</h3>
              {!x ? <p>Did not do this.</p> : (
                <>
                  <p className="quiet">{x.location ? <code>{x.location}</code> : 'Line unknown'}{x.job && `, in the job ${x.job}`}</p>
                  {!sameText && <pre>{x.text}</pre>}
                  {x.error && <p><b>Error:</b> {x.error}</p>}
                  <h4>{x.type === 'call' ? 'Sent' : 'Values'}</h4><Values value={x.input} />
                  <h4>{x.type === 'call' ? 'Answer, from the recording' : `Rows${x.count === null ? '' : `: ${x.count}`}`}</h4><Values value={x.output} />
                  {x.count !== null && Array.isArray(x.output) && x.count > x.output.length && x.output.length > 0 && <p className="quiet">Only the first {x.output.length} rows were kept.</p>}
                </>
              )}
            </div>
          ))}
        </div>
      </details>
    </li>
  )
}

const Values = ({ value }: { value: unknown }) => (Array.isArray(value) && !value.length ? <p className="quiet">None</p> : <pre>{typeof value === 'string' ? value : Array.isArray(value) ? value.map(v => JSON.stringify(v)).join('\n') : JSON.stringify(value, null, 2)}</pre>)

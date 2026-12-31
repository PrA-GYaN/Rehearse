import { type Difference, isReliable, type Rehearsal } from '@rehearse/engine'

const SHOWN = 10
const show = (v: unknown) => {
  const text = JSON.stringify(v) ?? 'nothing'
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}
const line = (d: Difference) =>
  d.kind === 'changed' ? `${d.path}: ${show(d.base)} -> ${show(d.candidate)}`
  : d.kind === 'missing' ? `${d.path}: missing, was ${show(d.base)}`
  : `${d.path}: new, ${show(d.candidate)}`

export function formatReport({ total, results, candidateStopped, fidelity }: Rehearsal): string {
  const changed = results.filter(r => r.differences.length)
  const ignored = Map.groupBy(results.flatMap(r => r.ignored), i => i.reason)
  const swapped = results.reduce((n, r) => n + r.swaps.base.length, 0)
  const out: string[] = []
  if (!isReliable(fidelity)) {
    const percent = Math.floor((fidelity.matched / fidelity.total) * 100)
    out.push(`WARNING: these results may be unreliable. Only ${percent}% of requests gave the recorded answer when the base version was replayed.`)
    for (const m of fidelity.mismatches.slice(0, 3)) out.push(`  #${m.request} ${m.method} ${m.url}: ${m.differences[0] ? line(m.differences[0]) : ''}`)
    out.push('')
  }
  out.push(`${results.length} of ${total} requests replayed. ${results.length - changed.length} matched, ${changed.length} changed.`)
  for (const r of changed.slice(0, SHOWN)) {
    out.push('', `#${r.request} ${r.method} ${r.url}`, ...r.differences.slice(0, SHOWN).map(d => `  ${line(d)}`))
    if (r.differences.length > SHOWN) out.push(`  ... and ${r.differences.length - SHOWN} more`)
  }
  if (changed.length > SHOWN) out.push('', `... and ${changed.length - SHOWN} more changed requests`)
  if (candidateStopped) out.push('', `The new version stopped at request #${candidateStopped.request}: ${candidateStopped.reason}`)
  if (ignored.size) out.push('', ...[...ignored].map(([reason, found]) => `Ignored ${found.length} values: ${reason}.`))
  if (swapped) out.push('', `Replaced ${swapped} recorded IDs and tokens with the ones created during the replay.`)
  out.push('', `${fidelity.matched} of ${fidelity.total} requests gave the recorded answer when the base version was replayed.`)
  return out.join('\n')
}

const foundDifferences = (r: Rehearsal) => r.candidateStopped !== null || r.results.some(x => x.differences.length > 0)
/** An unreliable rehearsal without differences is not a pass: both versions may have failed in the same way. */
export const exitCode = (r: Rehearsal) => (foundDifferences(r) ? 1 : isReliable(r.fidelity) ? 0 : 2)

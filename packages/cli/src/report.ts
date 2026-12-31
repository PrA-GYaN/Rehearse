import { DATABASE, type Difference, fieldOf, HIDDEN, hasDifferences, isReliable, type Rehearsal } from '@rehearse/engine'

const SHOWN = 10
const show = (v: unknown) => {
  const text = JSON.stringify(v) ?? 'nothing'
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}
const line = (d: Difference) =>
  d.kind === 'changed' && d.base === HIDDEN && d.candidate === HIDDEN ? `${d.path}: changed ${HIDDEN}` :
  d.kind === 'changed' ? `${d.path}: ${show(d.base)} -> ${show(d.candidate)}`
  : d.kind === 'missing' ? `${d.path}: missing, was ${show(d.base)}`
  : `${d.path}: new, ${show(d.candidate)}`

export function formatReport({ total, results, candidateStopped, fidelity, database, background, unfinished, unstable }: Rehearsal): string {
  const changed = results.filter(r => r.differences.length)
  const ignored = new Map<string, number>()
  for (const { route, ignored: found } of [...results, { route: DATABASE, ignored: database?.ignored ?? [] }]) {
    for (const i of found) {
      const key = `- ${route} ${fieldOf(i.path)}: ${i.reason}`
      ignored.set(key, (ignored.get(key) ?? 0) + 1)
    }
  }
  const swapped = results.reduce((n, r) => n + r.swapped, 0)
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
  for (const [title, found] of [['Calls made outside any request', background], ['Final database', database?.differences ?? []]] as const) {
    if (!found.length) continue
    out.push('', `${title}: ${found.length} differences`, ...found.slice(0, SHOWN).map(d => `  ${line(d)}`))
    if (found.length > SHOWN) out.push(`  ... and ${found.length - SHOWN} more`)
  }
  if (database?.schemaChanges.length) out.push('', 'Schema changes, not counted as differences:', ...database.schemaChanges.map(c => `  ${c}`))
  if (!database) out.push('', 'The final database was not compared, because the new version did not finish.')
  if (unfinished) out.push('', `Jobs from ${unfinished} requests did not finish in time, also in the base version.`)
  if (candidateStopped) out.push('', `The new version stopped at request #${candidateStopped.request}: ${candidateStopped.reason}`)
  if (unstable?.length) out.push('', 'These also change when the old version is replayed twice, so the new version may not be the cause:', ...unstable.map(u => `- ${u}`))
  if (ignored.size) out.push('', 'Ignored:', ...[...ignored].sort(([a], [b]) => a.localeCompare(b)).map(([about, times]) => `${about} (${times}x)`))
  if (swapped) out.push('', `Replaced ${swapped} recorded IDs and tokens with the ones created during the replay.`)
  out.push('', `${fidelity.matched} of ${fidelity.total} requests gave the recorded answer when the base version was replayed.`)
  return out.join('\n')
}

/** An unreliable rehearsal without differences is not a pass: both versions may have failed in the same way. */
export const exitCode = (r: Rehearsal) => (hasDifferences(r) ? 1 : isReliable(r.fidelity) ? 0 : 2)

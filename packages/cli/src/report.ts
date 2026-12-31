import type { Difference, Rehearsal } from '@rehearse/engine'

const SHOWN = 10
const show = (v: unknown) => {
  const text = JSON.stringify(v) ?? 'nothing'
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}
const line = (d: Difference) =>
  d.kind === 'changed' ? `${d.path}: ${show(d.base)} -> ${show(d.candidate)}`
  : d.kind === 'missing' ? `${d.path}: missing, was ${show(d.base)}`
  : `${d.path}: new, ${show(d.candidate)}`

export function formatReport({ total, results, candidateStopped }: Rehearsal): string {
  const changed = results.filter(r => r.differences.length)
  const ignored = results.reduce((n, r) => n + r.ignored.length, 0)
  const out = [`${results.length} of ${total} requests replayed. ${results.length - changed.length} matched, ${changed.length} changed.`]
  for (const r of changed.slice(0, SHOWN)) {
    out.push('', `#${r.request} ${r.method} ${r.url}`, ...r.differences.slice(0, SHOWN).map(d => `  ${line(d)}`))
    if (r.differences.length > SHOWN) out.push(`  ... and ${r.differences.length - SHOWN} more`)
  }
  if (changed.length > SHOWN) out.push('', `... and ${changed.length - SHOWN} more changed requests`)
  if (candidateStopped) out.push('', `The new version stopped at request #${candidateStopped.request}: ${candidateStopped.reason}`)
  if (ignored) out.push('', `Ignored ${ignored} values: timestamps that differ by less than 5 seconds.`)
  return out.join('\n')
}

export const foundDifferences = (r: Rehearsal) => r.candidateStopped !== null || r.results.some(x => x.differences.length > 0)

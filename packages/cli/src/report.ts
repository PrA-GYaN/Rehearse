import { type Coverage, DATABASE, type Difference, type ExactLine, type ExtraQueries, type Finding, fieldOf, HIDDEN, hasDifferences, isReliable, type Rehearsal } from '@rehearse/engine'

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

export const TITLES: Record<Finding['cause']['kind'], string> = {
  'different-data': 'different data', 'different-query': 'different query', 'missing-or-extra': 'missing or extra step',
  'different-result': 'same data, different result', unknown: 'cause unknown',
}
export const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

/** `src/pricing.ts:7`, with the old number when that is another one. */
export function lineName({ file, base, candidate }: ExactLine): string {
  if (candidate === null) return `${file}:${base} of the old version, which the new version does not have or run`
  if (base === null) return `${file}:${candidate}, which the old version does not have or run`
  return `${file}:${candidate}${base === candidate ? '' : ` (line ${base} in the old version)`}`
}
function describeLine(l: ExactLine | null | undefined): string[] {
  if (!l) return []
  return [`First different line: ${lineName(l)}`, ...(l.values ? [`  ${line({ path: l.name ?? 'value', kind: 'changed', ...l.values })}`] : [])]
}

function describe({ cause, requests, knockOn, example, changes }: Finding, i: number): string[] {
  const reach = requests.length || knockOn.length ? plural(requests.length, 'request') : 'final database only'
  const shown = cause.at ?? cause.after
  return [
    '', `Finding ${i + 1}: ${TITLES[cause.kind]} (${reach}${knockOn.length ? `, and ${knockOn.length} that failed because of them` : ''})`, cause.text,
    ...(shown ? [`${cause.at ? 'Where' : 'Last step before it'}: ${shown.what.length > 160 ? `${shown.what.slice(0, 157)}...` : shown.what}`] : []),
    ...describeLine(cause.line),
    ...changes.slice(0, SHOWN).map(c => `- ${c.route} ${c.field}: ${c.kind === 'added' ? 'new' : c.kind} (${c.count}x)`),
    ...(changes.length > SHOWN ? [`- and ${changes.length - SHOWN} more fields`] : []),
    ...(example === null ? [] : [`Simplest example: request #${example}`]),
  ]
}

const more = (n: number) => (n > 0 ? [`- and ${n} more`] : [])
function describeCoverage(c: Coverage | null): string[] {
  if (!c) return ['', 'Which of the changed lines ran could not be measured.']
  const missed = c.notRun.reduce((n, r) => n + r.lines, 0)
  return [
    ...(missed ? ['', `WARNING: ${missed} of ${plural(c.changed, 'changed line')} never ran, so this rehearsal says nothing about ${missed === 1 ? 'it' : 'them'}:`,
      ...c.notRun.slice(0, SHOWN).map(r => `- ${r.file}:${r.from}${r.to > r.from ? `-${r.to}` : ''}${r.name ? ` in ${r.name}` : ''}${r.version === 'base' ? ' (removed)' : ''}`), ...more(c.notRun.length - SHOWN)] : []),
    ...(c.notLoaded.length ? ['', 'WARNING: the app never loaded these changed files, so they were not tested:', ...c.notLoaded.slice(0, SHOWN).map(f => `- ${f}`), ...more(c.notLoaded.length - SHOWN)] : []),
    ...(c.notChecked.length ? ['', 'Compiled or bundled before they ran, so their changed lines could not be checked:', ...c.notChecked.slice(0, SHOWN).map(f => `- ${f}`), ...more(c.notChecked.length - SHOWN)] : []),
  ]
}
const describeExtra = (q: ExtraQueries) => [
  '', `WARNING: ${q.route} now makes up to ${q.total} queries instead of ${q.totalBefore} (${plural(q.requests, 'request')}).`,
  `This one ran ${q.times} times in request #${q.example}${q.location ? `, at ${q.location}` : ''}: ${q.query.length > 160 ? `${q.query.slice(0, 157)}...` : q.query}`,
]

export function formatReport({ total, results, candidateStopped, fidelity, database, background, unfinished, unstable, findings, coverage, extraQueries, linesFailed }: Rehearsal): string {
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
  if (!candidateStopped) out.push(...describeCoverage(coverage))
  out.push(...extraQueries.slice(0, SHOWN).flatMap(describeExtra))
  out.push(...findings.slice(0, SHOWN).flatMap(describe))
  if (linesFailed) out.push('', `The exact lines could not be looked for: ${linesFailed}`)
  if (findings.length > SHOWN) out.push('', `... and ${findings.length - SHOWN} more findings`)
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

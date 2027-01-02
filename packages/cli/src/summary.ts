/**
 * The result of a rehearsal as a pull request comment. Anyone who can see the pull request can read it, so it names
 * routes, fields, files and lines, but never shows a recorded value, a query or the app's output.
 */
import { type Coverage, type ExtraQueries, type Finding, hasDifferences, isReliable, type Rehearsal } from '@rehearse/engine'
import { lineName, plural, TITLES } from './report.ts'

const SHOWN = 10
const FIELDS = 5
const MAX_LENGTH = 200

/** Names come from the code and the recording. As code they can't add links, pictures or mentions. */
export function code(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  const short = line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH - 3)}...` : line
  const ticks = '`'.repeat(Math.max(0, ...(short.match(/`+/g) ?? []).map(t => t.length)) + 1)
  return ticks.length > 1 ? `${ticks} ${short} ${ticks}` : `\`${short || ' '}\``
}
/** A sentence that has names in it. An invisible space stops `@name` and `#1` from becoming a mention or a link. */
export const plain = (text: string) =>
  text.replace(/\s+/g, ' ').replace(/[\\`*_[\]<>&|~]/g, c => (c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '&' ? '&amp;' : `\\${c}`)).replace(/[@#]/g, '$&\u200b').replace(/:\/\//g, ':\u200b//')

const more = (n: number, what: string) => (n > 0 ? [`- and ${plural(n, `more ${what}`)}`] : [])
const list = (items: string[], what: string) => [...items.slice(0, SHOWN).map(i => `- ${i}`), ...more(items.length - SHOWN, what)]

function describe({ cause, requests, knockOn, changes }: Finding, i: number): string[] {
  const reach = requests.length || knockOn.length ? plural(requests.length, 'request') : 'final database only'
  return [
    '', `**${i + 1}. ${TITLES[cause.kind].replace(/^./, c => c.toUpperCase())}** (${reach}${knockOn.length ? `, and ${knockOn.length} that failed because of them` : ''})`,
    '', plain(cause.text), '',
    ...(cause.line ? [`First different line: ${code(lineName(cause.line))}`, ''] : []),
    ...changes.slice(0, FIELDS).map(c => `- ${code(c.route)} ${code(c.field)}: ${c.kind === 'added' ? 'new' : c.kind} (${c.count}x)`), ...more(changes.length - FIELDS, 'field'),
  ]
}

function describeCoverage(c: Coverage | null): string[] {
  if (!c) return ['', 'Which of the changed lines ran could not be measured.']
  const missed = c.notRun.reduce((n, r) => n + r.lines, 0)
  const places = c.notRun.map(r => `${code(`${r.file}:${r.from}${r.to > r.from ? `-${r.to}` : ''}`)}${r.name ? ` in ${code(r.name)}` : ''}${r.version === 'base' ? ' (removed)' : ''}`)
  return [
    ...(missed ? ['', `**${missed} of ${plural(c.changed, 'changed line')} never ran**, so this says nothing about ${missed === 1 ? 'it' : 'them'}:`, '', ...list(places, 'place')]
      : c.changed ? ['', `${c.changed === 1 ? 'The changed line' : `All ${c.changed} changed lines`} that could be checked ran.`]
      : c.notLoaded.length || c.notChecked.length ? [] : ['', 'No JavaScript or TypeScript code of the app was changed.']),
    ...(c.notLoaded.length ? ['', '**The app never loaded these changed files**, so they were not tested:', '', ...list(c.notLoaded.map(code), 'file')] : []),
    ...(c.notChecked.length ? ['', 'Compiled or bundled before they ran, so their changed lines could not be checked:', '', ...list(c.notChecked.map(code), 'file')] : []),
  ]
}
const describeExtra = (q: ExtraQueries) =>
  `${code(q.route)} now makes up to ${q.total} queries instead of ${q.totalBefore} (${plural(q.requests, 'request')})${q.location ? `. The repeated one is at ${code(q.location)}` : ''}`

export interface About { recording: string; base: string; candidate: string; /** The commit that was pushed. */ commit?: string | undefined; /** The log of this run. */ log?: string | undefined }
const footer = ({ recording, base, candidate, commit, log }: About) => [
  '', `<sub>Recording ${code(recording)}, ${code(base)} against ${code(candidate)}${commit ? `, for commit ${code(commit.slice(0, 7))}` : ''}. Recorded values are left out on purpose.${log ? ` [Full log](${log})` : ''}</sub>`,
]

function headline(r: Rehearsal): string {
  const changed = r.results.filter(x => x.differences.length).length
  if (r.candidateStopped) return 'the new version stopped'
  if (changed) return `${changed} of ${plural(r.total, 'request')} changed`
  if (hasDifferences(r)) return 'no answer changed, but something else did'
  return isReliable(r.fidelity) ? `no differences in ${plural(r.total, 'request')}` : 'this result can’t be trusted'
}

export function formatSummary(r: Rehearsal, about: About): string {
  const { fidelity, findings, extraQueries, candidateStopped, database } = r
  return [
    `### Rehearse: ${headline(r)}`,
    ...(isReliable(fidelity) ? [] : ['', `**These results may be unreliable.** Only ${Math.floor((fidelity.matched / fidelity.total) * 100)}% of requests gave the recorded answer when the old version was replayed.`]),
    ...(candidateStopped ? ['', `The new version crashed or stopped answering at request ${candidateStopped.request} of ${r.total}. Later requests were not compared.`] : []),
    ...findings.slice(0, SHOWN).flatMap(describe),
    ...(findings.length > SHOWN ? ['', `And ${plural(findings.length - SHOWN, 'more finding')}.`] : []),
    ...(candidateStopped ? [] : describeCoverage(r.coverage)),
    ...(extraQueries.length ? ['', '**Extra queries**', '', ...list(extraQueries.map(describeExtra), 'route')] : []),
    ...(database?.schemaChanges.length ? ['', `${plural(database.schemaChanges.length, 'schema change')}, not counted as a difference.`] : []),
    ...(r.unfinished ? ['', `Jobs from ${plural(r.unfinished, 'request')} did not finish in time, also in the old version.`] : []),
    ...(r.unstable?.length ? ['', `${plural(r.unstable.length, 'field')} also changed when the old version was replayed twice, so the new version may not be the cause. The log names them.`] : []),
    ...footer(about),
  ].join('\n')
}

/** The reason can hold the app's output, so it stays in the log. */
export const formatFailure = (about: About) =>
  ['### Rehearse: the rehearsal failed', '', 'Nothing was compared, so this says nothing about the change. The log of this run shows the reason.', ...footer(about)].join('\n')

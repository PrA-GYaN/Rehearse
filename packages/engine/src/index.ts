import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type Exchange, FORMAT_VERSION, type OutgoingEvent, readEvents, type RecordingMeta, recordingFiles, toExchanges } from '@rehearse/protocol'
import { Causes, type Finding, group, type Place } from './cause.ts'
import { type Comparison, compareCalls, compareJobs, compareResponses, type Difference, newTokens, type SameValue } from './compare.ts'
import { type Coverage, changedSources, findCoverage } from './coverage.ts'
import { compareDatabases, type DatabaseComparison } from './database.ts'
import { detailsOf, type RequestDetails } from './details.ts'
import { type ExtraQueries, findExtraQueries } from './extra-queries.ts'
import { type IdMap, isOpaque, urlPattern } from './ids.ts'
import { openRecordingKey } from './key.ts'
import { type ExactLine, Lines } from './lines.ts'
import { findKnockOns } from './knock-on.ts'
import { type Run, replay, type Side } from './replay.ts'
import { type Config, DATABASE, fieldOf, Rules, routeOf } from './rules.ts'
import { Secrets } from './secrets.ts'

export * from './app.ts'
export * from './cause.ts'
export * from './compare.ts'
export type { Coverage, NotRun } from './coverage.ts'
export * from './database.ts'
export type { RequestDetails, SideDetails, StepDetails, StepSide } from './details.ts'
export { removeAll } from './docker.ts'
export type { ExtraQueries } from './extra-queries.ts'
export * from './ids.ts'
export { newRecordingKey } from './key.ts'
export type { ExactLine } from './lines.ts'
export * from './postgres.ts'
export * from './replay.ts'
export * from './rules.ts'
export { HIDDEN, Secrets } from './secrets.ts'

export interface RequestResult extends Comparison { request: number; method: string; url: string; route: string; swapped: number }
/** How well base's replay repeats the recording. If it is low, both sides may be failing in the same way. */
export interface Fidelity { matched: number; total: number; mismatches: ({ request: number; method: string; url: string } & Comparison)[] }
export const MIN_FIDELITY = 0.95
export const isReliable = ({ matched, total }: Fidelity) => matched / total >= MIN_FIDELITY
export interface Rehearsal {
  total: number
  results: RequestResult[]
  fidelity: Fidelity
  /** Null when the candidate stopped early, because its database is then incomplete. */
  database: DatabaseComparison | null
  /** Calls to addresses that only one version uses, made outside any request. */
  background: Difference[]
  /** Requests whose jobs did not finish in time when base was replayed. */
  unfinished: number
  /** The candidate crashed or hung here, while base answered. */
  candidateStopped: Run['stoppedAt']
  /** Fields that changed when base was replayed again, but can't be ignored. Null when a second replay wasn't needed. */
  unstable: string[] | null
  /** Differences that appear to share one cause, with the most affected requests first. */
  findings: Finding[]
  /** Why the exact lines could not be looked for. Null when they were, or when there was no need. */
  linesFailed: string | null
  /** Changed code that no request reached. Null when that could not be measured. */
  coverage: Coverage | null
  /** Queries that a request now repeats, also when its answer is the same. */
  extraQueries: ExtraQueries[]
  /** Both sides of every request that changed, or is named in a cause or a warning. */
  details: Map<number, RequestDetails>
}

export interface Recording { meta: RecordingMeta; exchanges: Exchange[]; background: OutgoingEvent[]; snapshot: string; key: Buffer }

export function loadRecording(dir: string): Recording {
  const files = recordingFiles(dir)
  const meta = JSON.parse(readFileSync(files.meta, 'utf8')) as RecordingMeta
  if (meta.version !== FORMAT_VERSION) throw new Error(`recording format ${meta.version} is not supported, record it again`)
  const key = openRecordingKey(meta)
  const events = readEvents(files.events, key)
  const exchanges = toExchanges(events)
  if (!exchanges.length) throw new Error('the recording has no requests')
  return { meta, exchanges, key, snapshot: files.snapshot, background: events.filter(e => e.type === 'outgoing').filter(e => e.request === null) }
}

/** Timers run at different moments in every replay, so only the addresses are compared, not the number of calls. */
function compareBackground(base: OutgoingEvent[], candidate: OutgoingEvent[]): Difference[] {
  const addresses = (calls: OutgoingEvent[]) => new Set(calls.map(c => `call ${c.method} ${urlPattern(c.url)}, outside any request`))
  const [a, b] = [addresses(base), addresses(candidate)]
  return [
    ...[...a].filter(p => !b.has(p)).map(p => ({ path: p, kind: 'missing' as const, base: 'called' })),
    ...[...b].filter(p => !a.has(p)).map(p => ({ path: p, kind: 'added' as const, candidate: 'called' })),
  ]
}

async function compareFinalData(a: Run, b: Run, isSecret: (name: string) => boolean): Promise<DatabaseComparison> {
  const [x, y] = [a.db.connect(), b.db.connect()]
  try {
    await Promise.all([x.connect(), y.connect()])
    return await compareDatabases({ db: x, ids: a.ids }, { db: y, ids: b.ids }, isSecret)
  } finally {
    await Promise.allSettled([x.end(), y.end()])
  }
}

export interface RehearseOptions { root: string; migrate?: string | undefined; config?: Config }

export async function rehearse(recordingDir: string, base: Side, candidate: Side, { config = {}, ...options }: RehearseOptions): Promise<Rehearsal> {
  const recording = loadRecording(recordingDir)
  const { exchanges, background, snapshot, key, meta } = recording
  const secrets = new Secrets(config.secrets)
  for (const [name, value] of Object.entries(process.env)) if (secrets.isSecret(name)) secrets.add(value)
  for (const e of exchanges) secrets.learnExchange(e)
  const workDir = mkdtempSync(path.join(tmpdir(), 'rehearse-run-'))
  const runs: Run[] = []
  const start = async (side: Side, exchanges = recording.exchanges) => {
    const run = await replay({ exchanges, background, snapshot, key, command: meta.command, workDir, ...options }, side)
    runs.push(run)
    for (const e of run.exchanges.values()) secrets.learnExchange(e)
    return run
  }
  try {
    // allSettled, so a failure on one side never leaves the other side's containers behind
    const measure = changedSources(base.cwd, candidate.cwd).length > 0
    const [a, b] = await Promise.allSettled([start({ ...base, measure }), start({ ...candidate, measure })])
    if (a.status !== 'fulfilled') throw new Error(`base failed: ${a.reason?.message}`, { cause: a.reason })
    if (b.status !== 'fulfilled') throw new Error(`candidate failed: ${b.reason?.message}`, { cause: b.reason })
    const rules = new Rules(config)
    const result = await compareRuns(exchanges, a.value, b.value, rules, secrets)
    // After a crash, later requests never ran, so nothing can be said about what they would have reached.
    const coverage = b.value.stoppedAt ? null : await findCoverage(a.value, b.value)
    const finish = async (r: Compared) => {
      const { causes, ...explained } = explain(exchanges, a.value, b.value, r, secrets, Boolean(options.migrate))
      // The databases were compared, so they can make room for the next ones.
      await Promise.all(runs.splice(0).map(run => run.db.stop()))
      const linesFailed = causes && (await findLines(explained.findings, causes, exchanges, base, candidate, start))
      return hide({ ...r, coverage, ...explained, linesFailed }, secrets)
    }
    if (!hasDifferences(result) && !result.fidelity.mismatches.length) return await finish(result)

    // Replay base again. What changes without a change in the code is noise.
    const again = await start({ name: `${base.name}-again`, cwd: base.cwd })
    if (again.stoppedAt) throw new Error(`base stopped at request ${again.stoppedAt.request} when it was replayed again: ${again.stoppedAt.reason}`)
    const repeat = await compareRuns(exchanges, a.value, again, rules, secrets)
    const unstable = [
      ...repeat.results.flatMap(r => rules.learnNoise(r.route, r.differences).map(d => `${r.route} ${fieldOf(d.path)}`)),
      ...rules.learnNoise(DATABASE, repeat.database?.differences ?? []).map(d => `${DATABASE} ${fieldOf(d.path)}`),
    ]
    return await finish({ ...applyRules(result, rules), unstable: [...new Set(unstable)] })
  } catch (error) {
    throw new Error(secrets.text((error as Error).message)) // without the cause, which could show a secret
  } finally {
    await Promise.all(runs.map(r => r.db.stop()))
    rmSync(workDir, { recursive: true, force: true })
  }
}

type Compared = Omit<Rehearsal, 'findings' | 'details' | 'coverage' | 'extraQueries' | 'linesFailed'>
export const hasDifferences = (r: Compared) => r.candidateStopped !== null || r.results.some(x => x.differences.length > 0)
  || r.background.length > 0 || (r.database?.differences.length ?? 0) > 0

/** Random values that were never paired are no reason to say that a step is different. */
const sameStep = (base: IdMap, candidate: IdMap): SameValue => {
  const same = newTokens(base, candidate)
  return (a, b, field) => same(a, b, field) ?? (isOpaque(a) && isOpaque(b) && base.recordedToken(a) === undefined && candidate.recordedToken(b) === undefined ? 'random values' : null)
}

function explain(exchanges: Exchange[], base: Run, candidate: Run, r: Compared, secrets: Secrets, migrated: boolean): Pick<Rehearsal, 'findings' | 'details' | 'extraQueries'> & { causes: Causes | null } {
  const answered = exchanges.flatMap(({ request: { request, method, url } }) => {
    const [x, y] = [base.exchanges.get(request), candidate.exchanges.get(request)]
    return x && y ? [{ request, route: routeOf(method, url), base: x, candidate: y }] : []
  })
  const extraQueries = findExtraQueries(answered)
  if (!hasDifferences(r) && !extraQueries.length) return { findings: [], details: new Map(), extraQueries, causes: null }
  const causes = new Causes(answered, sameStep(base.ids, candidate.ids), migrated)
  const changed = new Set(r.results.filter(x => x.differences.length).map(x => x.request))
  const knockOns = findKnockOns(exchanges.map(recorded => {
    const { request } = recorded.request
    return { recorded, status: candidate.exchanges.get(request)?.response.status ?? null, baseStatus: base.exchanges.get(request)?.response.status ?? 0, changed: changed.has(request) }
  }))
  const findings = group({ results: r.results, database: r.database?.differences ?? [], background: r.background, causes, knockOns, fieldOf })
  const shown = new Set([...changed, ...findings.flatMap(f => [f.cause.at?.request, f.cause.after?.request]), ...extraQueries.map(q => q.example)])
  return { causes, findings, extraQueries, details: new Map(answered.filter(a => shown.has(a.request)).map(a => [a.request, detailsOf(a.base, a.candidate, causes.stepsOf(a.request), secrets)])) }
}

/** Findings that the report shows. Looking for more lines would only make the rehearsal slower. */
const MAX_LINES = 10

/** Adds the exact line to each finding that the code can explain. Returns why that failed, because the findings are right without it. */
async function findLines(findings: Finding[], causes: Causes, exchanges: Exchange[], base: Side, candidate: Side, start: (side: Side, exchanges: Exchange[]) => Promise<Run>): Promise<string | null> {
  const open: { finding: Finding; request: number }[] = []
  try {
    const lines = await Lines.open(base.cwd, candidate.cwd)
    for (const finding of findings.slice(0, MAX_LINES)) {
      const { cause } = finding
      if (cause.kind === 'unknown' || cause.kind === 'different-data') continue // not explained by the code of a request
      cause.line = lines.ownLine(finding)
      const request = cause.at?.request ?? cause.after?.request ?? finding.requests[0]
      if (!cause.line && request !== undefined) open.push({ finding, request })
    }
    if (!open.length || !lines.canTrace) return null
    const requests = [...new Set(open.map(o => o.request))]
    const needed = exchanges.slice(0, exchanges.findIndex(e => e.request.request === Math.max(...requests)) + 1)
    const sides = [{ ...base, name: 'base-lines', trace: lines.plan('base', requests) }, { ...base, name: 'base-lines-again', trace: lines.plan('base', requests) }, { ...candidate, name: 'candidate-lines', trace: lines.plan('candidate', requests) }]
    const started = await Promise.allSettled(sides.map(s => start(s, needed)))
    const failed = started.find(s => s.status === 'rejected')
    if (failed) throw failed.reason
    const [a, again, b] = started.flatMap(s => (s.status === 'fulfilled' ? [s.value] : [])) as [Run, Run, Run]
    if (!a.trace || !again.trace || !b.trace) throw new Error('the app stopped without giving its values')
    const same = sameStep(a.ids, b.ids)
    for (const { finding, request } of open) finding.cause.line = lines.find(request, { base: a.trace, again: again.trace, candidate: b.trace }, same, Lines.until(causes, request, finding))
    return null
  } catch (error) {
    for (const { finding } of open) delete finding.cause.line
    return (error as Error).message
  }
}

function applyRules(r: Compared, rules: Rules): Compared {
  const mismatches = r.fidelity.mismatches.map(m => rules.apply(routeOf(m.method, m.url), m)).filter(m => m.differences.length)
  return {
    ...r, results: r.results.map(x => rules.apply(x.route, x)), database: r.database && rules.apply(DATABASE, r.database),
    fidelity: { ...r.fidelity, mismatches, matched: r.fidelity.total - mismatches.length },
  }
}

/** The last step before a result leaves this package. */
function hide(r: Rehearsal, secrets: Secrets): Rehearsal {
  const clean = <T extends Comparison>(c: T): T => ({
    ...c, differences: c.differences.map(d => secrets.difference(d)), ignored: c.ignored.map(i => ({ ...i, path: secrets.text(i.path) })),
  })
  const about = <T extends Comparison & { url: string }>(c: T): T => ({ ...clean(c), url: secrets.text(c.url) })
  const exact = (l: ExactLine): ExactLine => {
    // The path has every name on the line, so a value next to a password is hidden too.
    const d = l.values && secrets.difference({ path: [l.name, ...l.uses].join(' '), kind: 'changed', ...l.values })
    return { ...l, name: l.name && secrets.text(l.name), values: d && { base: d.base, candidate: d.candidate } }
  }
  const place = (p: Place | null) => p && { ...p, what: secrets.text(p.what) }
  return {
    ...r, findings: r.findings.map(f => ({ ...f, cause: { ...f.cause, at: place(f.cause.at), after: place(f.cause.after), ...(f.cause.line ? { line: exact(f.cause.line) } : {}) }, changes: f.changes.map(c => ({ ...c, route: secrets.text(c.route), field: secrets.text(c.field) })) })),
    results: r.results.map(x => ({ ...about(x), route: secrets.text(x.route) })), fidelity: { ...r.fidelity, mismatches: r.fidelity.mismatches.map(about) },
    database: r.database && clean(r.database), background: r.background.map(d => secrets.difference(d)),
    candidateStopped: r.candidateStopped && { ...r.candidateStopped, reason: secrets.text(r.candidateStopped.reason) },
    linesFailed: r.linesFailed && secrets.text(r.linesFailed),
    unstable: r.unstable?.map(u => secrets.text(u)) ?? null,
    extraQueries: r.extraQueries.map(q => ({ ...q, route: secrets.text(q.route), query: secrets.text(q.query) })),
  }
}

async function compareRuns(exchanges: Exchange[], base: Run, candidate: Run, rules: Rules, secrets: Secrets): Promise<Compared> {
  if (base.stoppedAt) throw new Error(`base stopped at request ${base.stoppedAt.request}: ${base.stoppedAt.reason}`)
  const results: RequestResult[] = []
  const fidelity: Fidelity = { matched: 0, total: exchanges.length, mismatches: [] }
  const same = newTokens(base.ids, candidate.ids)
  for (const recorded of exchanges) {
    const { request, response } = recorded
    const x = base.exchanges.get(request.request)
    const y = candidate.exchanges.get(request.request)
    if (!x) throw new Error(`base has no result for request ${request.request}`)
    const about = { request: request.request, method: request.method, url: request.url }
    const route = routeOf(request.method, request.url)
    const unordered = rules.unordered(route)
    const matches = (from: unknown, to: unknown, field: string) => (base.ids.isPair(from, to, field) ? 'matched ID' : null)
    const health = rules.apply(route, compareCalls(recorded.outgoing, x.outgoing, matches, compareResponses(response, x.response, matches, unordered)))
    if (health.differences.length) fidelity.mismatches.push({ ...about, ...health })
    else fidelity.matched++
    if (!y) {
      if (candidate.stoppedAt) continue // keep checking base
      throw new Error(`candidate has no result for request ${request.request}`)
    }
    const unfinished = { base: base.unfinished.get(request.request) ?? [], candidate: candidate.unfinished.get(request.request) ?? [] }
    const comparison = compareCalls(x.outgoing, y.outgoing, same, compareResponses(x.response, y.response, same, unordered))
    results.push({
      ...about, route, ...rules.apply(route, compareJobs(x.jobs, y.jobs, unfinished, comparison)),
      swapped: base.swaps.get(request.request)?.length ?? 0,
    })
  }
  const database = candidate.stoppedAt ? null : await compareFinalData(base, candidate, secrets.isSecret)
  return {
    total: exchanges.length, results, fidelity, candidateStopped: candidate.stoppedAt, unfinished: base.unfinished.size, unstable: null,
    database: database && rules.apply(DATABASE, database), background: compareBackground(base.background, candidate.background),
  }
}

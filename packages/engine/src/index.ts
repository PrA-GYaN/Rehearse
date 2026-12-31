import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type Exchange, FORMAT_VERSION, type OutgoingEvent, readEvents, type RecordingMeta, recordingFiles, toExchanges } from '@rehearse/protocol'
import { type Comparison, compareCalls, compareJobs, compareResponses, type Difference, newTokens } from './compare.ts'
import { compareDatabases, type DatabaseComparison } from './database.ts'
import { type Swap, urlPattern } from './ids.ts'
import { type Run, replay, type Side } from './replay.ts'

export * from './app.ts'
export * from './compare.ts'
export * from './database.ts'
export { removeAll } from './docker.ts'
export * from './ids.ts'
export * from './postgres.ts'
export * from './replay.ts'

export interface RequestResult extends Comparison { request: number; method: string; url: string; base: Exchange; candidate: Exchange; swaps: { base: Swap[]; candidate: Swap[] } }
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
}

export interface Recording { meta: RecordingMeta; exchanges: Exchange[]; background: OutgoingEvent[]; snapshot: string }

export function loadRecording(dir: string): Recording {
  const files = recordingFiles(dir)
  const meta = JSON.parse(readFileSync(files.meta, 'utf8')) as RecordingMeta
  if (meta.version !== FORMAT_VERSION) throw new Error(`recording format ${meta.version} is not supported, record it again`)
  const events = readEvents(files.events)
  const exchanges = toExchanges(events)
  if (!exchanges.length) throw new Error('the recording has no requests')
  return { meta, exchanges, snapshot: files.snapshot, background: events.filter(e => e.type === 'outgoing').filter(e => e.request === null) }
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

async function compareFinalData(a: Run, b: Run): Promise<DatabaseComparison> {
  const [x, y] = [a.db.connect(), b.db.connect()]
  try {
    await Promise.all([x.connect(), y.connect()])
    return await compareDatabases({ db: x, ids: a.ids }, { db: y, ids: b.ids })
  } finally {
    await Promise.allSettled([x.end(), y.end()])
  }
}

export interface RehearseOptions { root: string; migrate?: string | undefined }

export async function rehearse(recordingDir: string, base: Side, candidate: Side, options: RehearseOptions): Promise<Rehearsal> {
  const recording = loadRecording(recordingDir)
  const { exchanges, background, snapshot, meta } = recording
  const workDir = mkdtempSync(path.join(tmpdir(), 'rehearse-run-'))
  const runs: Run[] = []
  try {
    // allSettled, so a failure on one side never leaves the other side's containers behind
    const plan = { exchanges, background, snapshot, command: meta.command, workDir, ...options }
    const [a, b] = await Promise.allSettled([base, candidate].map(async side => {
      const run = await replay(plan, side)
      runs.push(run)
      return run
    }))
    if (a?.status !== 'fulfilled') throw new Error(`base failed: ${a?.reason?.message}`, { cause: a?.reason })
    if (b?.status !== 'fulfilled') throw new Error(`candidate failed: ${b?.reason?.message}`, { cause: b?.reason })
    return await compareRuns(exchanges, a.value, b.value)
  } finally {
    await Promise.all(runs.map(r => r.db.stop()))
    rmSync(workDir, { recursive: true, force: true })
  }
}

async function compareRuns(exchanges: Exchange[], base: Run, candidate: Run): Promise<Rehearsal> {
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
    const matches = (from: unknown, to: unknown, field: string) => (base.ids.isPair(from, to, field) ? 'matched ID' : null)
    const health = compareCalls(recorded.outgoing, x.outgoing, matches, compareResponses(response, x.response, matches))
    if (health.differences.length) fidelity.mismatches.push({ ...about, ...health })
    else fidelity.matched++
    if (!y) {
      if (candidate.stoppedAt) continue // keep checking base
      throw new Error(`candidate has no result for request ${request.request}`)
    }
    const unfinished = { base: base.unfinished.get(request.request) ?? [], candidate: candidate.unfinished.get(request.request) ?? [] }
    const comparison = compareCalls(x.outgoing, y.outgoing, same, compareResponses(x.response, y.response, same))
    results.push({
      ...about, base: x, candidate: y, ...compareJobs(x.jobs, y.jobs, unfinished, comparison),
      swaps: { base: base.swaps.get(request.request) ?? [], candidate: candidate.swaps.get(request.request) ?? [] },
    })
  }
  return {
    total: exchanges.length, results, fidelity, candidateStopped: candidate.stoppedAt, unfinished: base.unfinished.size,
    database: candidate.stoppedAt ? null : await compareFinalData(base, candidate),
    background: compareBackground(base.background, candidate.background),
  }
}

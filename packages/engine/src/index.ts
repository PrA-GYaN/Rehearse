import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type Exchange, FORMAT_VERSION, readEvents, type RecordingMeta, recordingFiles, toExchanges } from '@rehearse/protocol'
import { type Comparison, compareResponses, newTokens } from './compare.ts'
import type { Swap } from './ids.ts'
import { type Run, replay, type Side } from './replay.ts'

export * from './app.ts'
export * from './compare.ts'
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
  /** The candidate crashed or hung here, while base answered. */
  candidateStopped: Run['stoppedAt']
}

export function loadRecording(dir: string): { meta: RecordingMeta; exchanges: Exchange[]; snapshot: string } {
  const files = recordingFiles(dir)
  const meta = JSON.parse(readFileSync(files.meta, 'utf8')) as RecordingMeta
  if (meta.version !== FORMAT_VERSION) throw new Error(`recording format ${meta.version} is not supported, record it again`)
  const exchanges = toExchanges(readEvents(files.events))
  if (!exchanges.length) throw new Error('the recording has no requests')
  return { meta, exchanges, snapshot: files.snapshot }
}

export async function rehearse(recordingDir: string, base: Side, candidate: Side): Promise<Rehearsal> {
  const { meta, exchanges, snapshot } = loadRecording(recordingDir)
  const workDir = mkdtempSync(path.join(tmpdir(), 'rehearse-run-'))
  try {
    // allSettled, so a failure on one side never leaves the other side's containers behind
    const [a, b] = await Promise.allSettled([base, candidate].map(s => replay(exchanges, snapshot, meta.command, s, workDir)))
    if (a?.status !== 'fulfilled') throw new Error(`base failed: ${a?.reason?.message}`, { cause: a?.reason })
    if (b?.status !== 'fulfilled') throw new Error(`candidate failed: ${b?.reason?.message}`, { cause: b?.reason })
    if (a.value.stoppedAt) {
      throw new Error(`base stopped at request ${a.value.stoppedAt.request}: ${a.value.stoppedAt.reason}`)
    }
    const results: RequestResult[] = []
    const fidelity: Fidelity = { matched: 0, total: exchanges.length, mismatches: [] }
    const same = newTokens(a.value.ids, b.value.ids)
    for (const { request, response } of exchanges) {
      const x = a.value.exchanges.get(request.request)
      const y = b.value.exchanges.get(request.request)
      if (!x) throw new Error(`base has no result for request ${request.request}`)
      const about = { request: request.request, method: request.method, url: request.url }
      const health = compareResponses(response, x.response, (from, to, field) => (a.value.ids.isPair(from, to, field) ? 'matched ID' : null))
      if (health.differences.length) fidelity.mismatches.push({ ...about, ...health })
      else fidelity.matched++
      if (!y) {
        if (b.value.stoppedAt) continue // keep checking base
        throw new Error(`candidate has no result for request ${request.request}`)
      }
      results.push({
        ...about, base: x, candidate: y, ...compareResponses(x.response, y.response, same),
        swaps: { base: a.value.swaps.get(request.request) ?? [], candidate: b.value.swaps.get(request.request) ?? [] },
      })
    }
    return { total: exchanges.length, results, fidelity, candidateStopped: b.value.stoppedAt }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

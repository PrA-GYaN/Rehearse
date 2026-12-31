/** Finds requests that failed only because an earlier request did, so one bug isn't reported many times. */
import type { Exchange } from '@rehearse/protocol'
import { IdMap } from './ids.ts'

export interface Outcome { recorded: Exchange; /** Status in the candidate, or null when it gave no answer. */ status: number | null; baseStatus: number; changed: boolean }

/** Maps each knock-on request to the request that failed first. */
export function findKnockOns(outcomes: Outcome[]): Map<number, number> {
  const out = new Map<number, number>()
  /** IDs and tokens that a failed request should have created, with that request. */
  const lost = new Map<string, number>()
  const seen = new Set<string>()
  for (const { recorded, status, baseStatus, changed } of outcomes) {
    const { request } = recorded.request
    const used = IdMap.usedBy(recorded, lost)
    const origin = used.map(id => lost.get(id)).find(o => o !== undefined)
    if (origin !== undefined && changed) out.set(request, origin)
    const created = IdMap.createdBy(recorded).filter(id => !seen.has(id))
    const failed = baseStatus < 400 && (status === null || status >= 400)
    for (const id of created) {
      seen.add(id)
      if (failed && recorded.request.method !== 'GET') lost.set(id, origin ?? request)
    }
  }
  return out
}

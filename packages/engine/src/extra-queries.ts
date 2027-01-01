/** Finds queries that a request now repeats, such as one for every row of a list. The answer can still be the same. */
import type { Exchange } from '@rehearse/protocol'
import { stepsOf } from './steps.ts'

export interface ExtraQueries {
  route: string
  query: string
  location: string | null
  /** How often one request ran this query, where that was the most. */
  times: number
  timesBefore: number
  /** All queries of that request. */
  total: number
  totalBefore: number
  /** That request, as an example. */
  example: number
  /** How many requests this happened in. */
  requests: number
}

const MIN_TIMES = 3

export function findExtraQueries(answered: { request: number; route: string; base: Exchange; candidate: Exchange }[]): ExtraQueries[] {
  const found = new Map<string, ExtraQueries>()
  for (const { request, route, base, candidate } of answered) {
    const [before, now] = [base, candidate].map(e => stepsOf(e).filter(s => s.type === 'query')) as [ReturnType<typeof stepsOf>, ReturnType<typeof stepsOf>]
    const more = now.length - before.length
    if (more < MIN_TIMES - 1) continue
    for (const [print, steps] of Map.groupBy(now, s => s.print)) {
      const [times, timesBefore] = [steps.length, before.filter(s => s.print === print).length]
      if (times < MIN_TIMES || times < 2 * timesBefore) continue
      // A loop whose query was only reworded is not new. Then the total hardly grows.
      if (more * 2 < times - timesBefore) continue
      const key = `${route}\n${print}`
      const known = found.get(key)
      const requests = (known?.requests ?? 0) + 1
      if (known && known.times >= times) known.requests = requests
      else found.set(key, { route, query: steps[0]?.text ?? '', location: steps[0]?.location ?? null, times, timesBefore, total: now.length, totalBefore: before.length, example: request, requests })
    }
  }
  return [...found.values()].sort((a, b) => b.times - a.times)
}

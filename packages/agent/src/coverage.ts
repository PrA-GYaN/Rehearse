/** Notes which parts of the app's own code ran, with the coverage that is built into Node. Only used in a replay. */
import { type Profiler, Session } from 'node:inspector'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CoverageEvent } from '@rehearse/protocol'

/** Must start before the app's own code is loaded. Returns null if coverage is not available. */
export function startCoverage(): (() => CoverageEvent | null) | null {
  const appDir = process.cwd() + path.sep
  const session = new Session()
  // The session is on this thread, so every answer arrives before `post` returns.
  const post = (method: string, params?: object): unknown => {
    let answer: unknown = null
    session.post(method, params, (error, result) => { if (!error) answer = result })
    return answer
  }
  try {
    session.connect()
    post('Profiler.enable')
    if (!post('Profiler.startPreciseCoverage', { callCount: false, detailed: true })) return null
  } catch {
    return null
  }
  return () => {
    const taken = post('Profiler.takePreciseCoverage') as Profiler.TakePreciseCoverageReturnType | null
    if (!taken) return null
    return {
      type: 'coverage',
      files: taken.result.flatMap(({ url, functions }) => {
        const file = url.startsWith('file:') ? fileURLToPath(url) : url
        if (!file.startsWith(appDir) || file.includes(`${path.sep}node_modules${path.sep}`)) return []
        return [{
          file: path.relative(appDir, file), url,
          ranges: functions.flatMap(f => f.ranges.map((r, i) => ({ start: r.startOffset, end: r.endOffset, ran: r.count > 0, ...(i === 0 && f.functionName ? { name: f.functionName } : {}) }))),
        }]
      }),
    }
  }
}

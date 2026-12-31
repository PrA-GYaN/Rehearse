import http from 'node:http'
import path from 'node:path'
import { type Exchange, formatTag, REQUEST_HEADER, readEvents, toExchanges } from '@rehearse/protocol'
import { App, freePort } from './app.ts'
import { IdMap, type Outgoing, type Reply, type Swap } from './ids.ts'
import { ReplayDatabase } from './postgres.ts'

export interface Side { name: string; cwd: string }
export interface Run {
  exchanges: Map<number, Exchange>
  /** Set when the app died or stopped answering. Later requests were not replayed. */
  stoppedAt: { request: number; reason: string } | null
  ids: IdMap
  /** Every ID that was swapped, by request, so the report can show it. */
  swaps: Map<number, Swap[]>
}

const SKIP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'expect'])

function send(app: App, { request }: Exchange, { url, headers: all, body }: Outgoing) {
  const headers = Object.fromEntries(Object.entries(all).filter(([k]) => !SKIP_HEADERS.has(k)))
  return new Promise<Reply>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: app.port, method: request.method, path: url,
      headers: { ...headers, [REQUEST_HEADER]: formatTag(request, app.key), ...(body.length ? { 'content-length': body.length } : {}) },
      timeout: 30_000,
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', d => chunks.push(d)).once('error', reject)
        .once('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.once('timeout', () => req.destroy(new Error('no answer after 30 s'))).once('error', reject).end(body)
  })
}

/** Replays every request, in order, against one version of the code with its own database. */
export async function replay(recording: Exchange[], snapshot: string, command: string[], side: Side, workDir: string): Promise<Run> {
  const db = await ReplayDatabase.start()
  try {
    await db.restore(snapshot)
    if (recording[0]) db.setClock(recording[0].request.at)
    const eventsFile = path.join(workDir, `${side.name}.ndjson`)
    const app = new App({
      command, cwd: side.cwd, eventsFile, mode: 'replay', startAt: recording[0]?.request.at,
      env: { DATABASE_URL: db.url, PORT: String(await freePort()) },
    })
    let stoppedAt: Run['stoppedAt'] = null
    const ids = new IdMap()
    const swaps: Run['swaps'] = new Map()
    try {
      await app.listening(eventsFile)
      for (const exchange of recording) {
        const outgoing = ids.swap(exchange)
        if (outgoing.swaps.length) swaps.set(exchange.request.request, outgoing.swaps)
        db.setClock(exchange.request.at)
        try {
          ids.learn(exchange, await send(app, exchange, outgoing))
        } catch (error) {
          await new Promise(r => setTimeout(r, 200)) // let a crashing app finish exiting
          const reason = app.running ? (error as Error).message : `the app crashed\n${app.output.trim()}`
          stoppedAt = { request: exchange.request.request, reason }
          break
        }
      }
    } finally {
      await app.stop()
    }
    const events = readEvents(eventsFile)
    // A crashed app can't finish its file, so keep whatever it managed to write.
    const complete = stoppedAt
      ? events.filter(e => e.type !== 'request' || events.some(r => r.type === 'response' && r.request === e.request && r.finished))
          .filter(e => e.type !== 'end')
      : events
    if (stoppedAt) complete.push({ type: 'end', events: complete.length })
    return { exchanges: new Map(toExchanges(complete).map(e => [e.request.request, e])), stoppedAt, ids, swaps }
  } finally {
    await db.stop()
  }
}

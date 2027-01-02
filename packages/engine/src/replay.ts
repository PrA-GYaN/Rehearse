import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { type CoverageEvent, type Exchange, formatTag, IDLE_HEADER, type OutgoingEvent, REQUEST_HEADER, readEvents, type TraceEvent, type TracePlan, toExchanges } from '@rehearse/protocol'
import { App, agentEnv } from './app.ts'
import { type Sandbox, sandboxArgs } from './container.ts'
import { IdMap, type Outgoing, type Reply, type Swap } from './ids.ts'
import { fitsInMemory, ReplayDatabase } from './postgres.ts'
import { Stub } from './stub.ts'

export interface Side { name: string; cwd: string; /** Find out which of its code ran. */ measure?: boolean; /** Note the values of its code. */ trace?: TracePlan }
export interface Plan {
  exchanges: Exchange[]
  /** Outgoing calls that no request started, such as those made while starting. */
  background: OutgoingEvent[]
  snapshot: string
  key: Buffer
  command: string[]
  /** Runs in each version's folder before its app starts. */
  migrate?: string | undefined
  /** The repository, which holds the installed packages. */
  root: string
  workDir: string
}
export interface Run {
  exchanges: Map<number, Exchange>
  /** Set when the app died or stopped answering. Later requests were not replayed. */
  stoppedAt: { request: number; reason: string } | null
  ids: IdMap
  /** Every ID that was swapped, by request, so the report can show it. */
  swaps: Map<number, Swap[]>
  /** Jobs and other work that did not finish in time, by request. */
  unfinished: Map<number, string[]>
  background: OutgoingEvent[]
  /** Null when the app could not tell which of its code ran. */
  coverage: CoverageEvent | null
  /** Null when it was not asked for, or the app could not give it. */
  trace: TraceEvent | null
  cwd: string
  /** Still running, so its contents can be compared. The caller stops it. */
  db: ReplayDatabase
}

const PORT = 3000 // each app has a private network, so this is always free
export const JOB_LIMIT_MS = 30_000
/** Includes creating the container, which is slow on a busy disk. An app that crashes is noticed at once. */
const START_LIMIT_MS = 120_000
const SKIP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'expect'])

function call(socketPath: string, method: string, url: string, headers: http.OutgoingHttpHeaders, body?: Buffer, timeout = 30_000) {
  return new Promise<Reply>((resolve, reject) => {
    const req = http.request({
      socketPath, method, path: url, timeout, agent: false,
      headers: { host: `127.0.0.1:${PORT}`, ...headers, ...(body?.length ? { 'content-length': body.length } : {}) },
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', d => chunks.push(d)).once('error', reject)
        .once('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.once('timeout', () => req.destroy(new Error(`no answer after ${timeout / 1000} s`))).once('error', reject).end(body)
  })
}

const send = (gate: string, key: string, { request }: Exchange, { url, headers, body }: Outgoing) =>
  call(gate, request.method, url, {
    ...Object.fromEntries(Object.entries(headers).filter(([k]) => !SKIP_HEADERS.has(k))), [REQUEST_HEADER]: formatTag(request, key),
  }, body)

/** Waits for the jobs and other work a request started. Returns what did not finish. */
const settle = async (gate: string, key: string): Promise<string[]> =>
  JSON.parse(String((await call(gate, 'GET', '/', { [IDLE_HEADER]: `${JOB_LIMIT_MS}.${key}` }, undefined, JOB_LIMIT_MS + 10_000)).body))

async function runMigration(command: string, sandbox: Sandbox, env: Record<string, string>) {
  const { name, args } = await sandboxArgs(sandbox, { ...env, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '' }, ['sh', '-c', command])
  const app = new App({ command: ['docker', ...args], container: name, cwd: sandbox.cwd, eventsFile: '', mode: 'record', env })
  await app.exited
  if (app.exitCode !== 0) throw new Error(`the migration failed:\n${app.output.trim()}`)
}

/** Replays every request, in order, against one version of the code with its own database and no network. */
export async function replay(plan: Plan, side: Side): Promise<Run> {
  const { exchanges: recording, workDir } = plan
  const dir = path.join(workDir, side.name)
  const [shared, sockets] = [path.join(dir, 'app'), path.join(dir, 'db')]
  mkdirSync(shared, { recursive: true })
  mkdirSync(sockets)
  chmodSync(sockets, 0o777) // the database server runs as another user; the folder above is private
  const [gate, stubSocket, eventsFile] = [path.join(shared, 'app.sock'), path.join(shared, 'stub.sock'), path.join(shared, 'events.ndjson')]

  const db = await ReplayDatabase.start({ socketDir: sockets, inMemory: fitsInMemory(plan.snapshot) })
  const ids = new IdMap()
  const stub = new Stub(recording, plan.background, ids)
  try {
    await db.restore(plan.snapshot, plan.key)
    const startAt = recording[0]?.request.at ?? Date.now()
    db.setClock(startAt)
    const sandbox: Sandbox = { database: db.container, cwd: side.cwd, root: plan.root, shared }
    if (plan.migrate) await runMigration(plan.migrate, sandbox, { DATABASE_URL: db.url })
    await stub.listen(stubSocket)

    const key = randomBytes(16).toString('hex')
    const traceFile = path.join(shared, 'trace.json')
    if (side.trace) writeFileSync(traceFile, JSON.stringify(side.trace))
    const env = {
      ...agentEnv(eventsFile, 'replay'), DATABASE_URL: db.url, PORT: String(PORT),
      REHEARSE_KEY: key, REHEARSE_CLOCK: String(startAt), REHEARSE_GATE: gate, REHEARSE_STUB: stubSocket,
      ...(side.measure ? { REHEARSE_COVERAGE: '1' } : {}), ...(side.trace ? { REHEARSE_TRACE: traceFile } : {}),
    }
    const { name, args } = await sandboxArgs(sandbox, env, plan.command)
    const app = new App({ command: ['docker', ...args], container: name, cwd: side.cwd, eventsFile, mode: 'replay', env })
    let stoppedAt: Run['stoppedAt'] = null
    const swaps: Run['swaps'] = new Map()
    const unfinished: Run['unfinished'] = new Map()
    try {
      await app.listening(eventsFile, START_LIMIT_MS)
      for (const exchange of recording) {
        const { request } = exchange.request
        const outgoing = ids.swap(exchange)
        if (outgoing.swaps.length) swaps.set(request, outgoing.swaps)
        db.setClock(exchange.request.at)
        try {
          ids.learn(exchange, await send(gate, key, exchange, outgoing))
          const waiting = await settle(gate, key)
          if (waiting.length) unfinished.set(request, waiting)
        } catch (error) {
          // Give a crashing app time to finish exiting.
          await Promise.race([app.exited, new Promise(r => setTimeout(r, 10_000))])
          const reason = app.running ? (error as Error).message : `the app crashed\n${app.output.trim()}`
          stoppedAt = { request, reason }
          break
        }
      }
    } finally {
      await app.stop()
    }
    const events = readEvents(eventsFile)
    // A crashed app can't finish its file, so keep whatever it managed to write.
    const complete = stoppedAt
      ? events.filter(e => e.type !== 'request' || (e.request !== stoppedAt.request && events.some(r => r.type === 'response' && r.request === e.request && r.finished)))
          .filter(e => e.type !== 'end')
      : events
    if (stoppedAt) complete.push({ type: 'end', events: complete.length })
    return {
      exchanges: new Map(toExchanges(complete).map(e => [e.request.request, e])), stoppedAt, ids, swaps, unfinished, db,
      background: events.filter(e => e.type === 'outgoing' && e.request === null) as OutgoingEvent[],
      coverage: events.find(e => e.type === 'coverage') ?? null, trace: events.find(e => e.type === 'trace') ?? null, cwd: side.cwd,
    }
  } catch (error) {
    await db.stop()
    throw error
  } finally {
    await stub.close()
  }
}

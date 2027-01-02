/**
 * Loaded into the app with `node --import`. Records requests, responses, queries, outgoing calls and jobs.
 * It must never change what the app does, and never fail silently.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { type AgentEvent, encodeBody, IDLE_HEADER, MAX_ROWS, parseTag, REQUEST_HEADER, sealLine } from '@rehearse/protocol'
import { startCoverage } from './coverage.ts'
import { Jobs } from './jobs.ts'
import { patchOutgoing } from './outgoing.ts'
import { installClock, installRandomness, Randomness, replayKey, setClock } from './replay.ts'
import { startTrace } from './trace.ts'

interface Context { request: number | null; positions: { next: number }; location: string | null; random?: Randomness; job?: string }

/** Requests that have not finished yet. */
let active = 0
/** Queries and outgoing calls that have not finished yet, also after their request was answered. */
let working = 0
const startWork = () => {
  working++
  let done = false
  return () => { if (!done) working = Math.max(0, working - 1); done = true }
}
const jobs = new Jobs<Context>()
const isBusy = () => active > 0 || working > 0 || jobs.unfinished.length > 0

const file = process.env.REHEARSE_EVENTS
const replaying = process.env.REHEARSE_MODE === 'replay'
if (file) install(file)

function install(file: string) {
  const key = replaying ? replayKey(process.env) : null
  const als = new AsyncLocalStorage<Context>()
  const coverage = key && process.env.REHEARSE_COVERAGE ? startCoverage() : null
  const trace = key && process.env.REHEARSE_TRACE ? startTrace(process.env.REHEARSE_TRACE, () => {
    const context = als.getStore()
    return context ? { request: context.request, step: context.positions.next } : null
  }) : null
  const writer = createWriter(file, () => [coverage?.(), trace?.()].filter(e => e != null))
  if (key) {
    if (process.env.REHEARSE_CLOCK) setClock(Number(process.env.REHEARSE_CLOCK))
    installClock()
    installRandomness(() => als.getStore()?.random)
  }
  patchHttp(als, writer, key)
  patchPg(als, writer)
  patchOutgoing({
    stub: key ? (process.env.REHEARSE_STUB ?? '/nowhere') : null,
    write: writer.write,
    caller: () => {
      const ctx = als.getStore()
      return { request: ctx?.request ?? null, position: ctx ? ctx.positions.next++ : 0, location: callSite(), ...(ctx?.job ? { job: ctx.job } : {}) }
    },
    started: () => (als.getStore() ? startWork() : () => {}),
  })
  jobs.install({ firstAttemptOnly: replaying }, () => als.getStore(), callSite, async ({ name, origin, location, run }) => {
    const request = origin?.request ?? null
    const context: Context = { request, positions: origin?.positions ?? { next: 0 }, location: null, job: name }
    if (key) context.random = new Randomness(`${request}:job:${name}`)
    const started = performance.now()
    let failed = true
    try {
      const result = await als.run(context, run)
      failed = false
      return result
    } finally {
      writer.write({ type: 'job', request, name, failed, durationMs: performance.now() - started, location })
    }
  })
}

/** Waits for jobs, queries and outgoing calls. Returns what was still not finished at the limit. */
async function waitUntilIdle(limitMs: number): Promise<string[]> {
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
  const tick = () => new Promise(r => setImmediate(r))
  for (const start = performance.now(); performance.now() - start < limitMs; ) {
    if (!isBusy()) {
      // Work often starts more work, so look again a moment later.
      await tick()
      await tick()
      if (!isBusy()) return []
    }
    jobs.wake()
    await pause(5)
  }
  const unfinished = jobs.unfinished.length ? jobs.unfinished : ['a query or outgoing call']
  jobs.forget()
  working = 0
  return unfinished
}

/** How long a stopping app may take to finish its requests and queued jobs. */
const STOP_LIMIT_MS = 30_000

type Writer = ReturnType<typeof createWriter>

/** `last` gives more events when the app stops. */
function createWriter(file: string, last: () => AgentEvent[]) {
  let fd: number | null = null
  let buffer: string[] = []
  let scheduled = false
  let count = 0
  let lines = 0
  const key = process.env.REHEARSE_FILE_KEY ? Buffer.from(process.env.REHEARSE_FILE_KEY, 'hex') : null
  const flush = () => {
    scheduled = false
    if (fd === null || !buffer.length) return
    const text = buffer.join('')
    const data = Buffer.from(key ? `${sealLine(key, text, lines++)}\n` : text)
    buffer = []
    for (let done = 0; done < data.length; ) done += writeSync(fd, data, done)
  }
  const write = (event: AgentEvent) => {
    // Package managers also load the agent. Only the process that opens a server gets a file.
    if (fd === null && event.type !== 'listening') return
    fd ??= openSync(file, 'a', 0o600)
    if (event.type !== 'end') count++
    buffer.push(`${JSON.stringify(event, (_, v) => (typeof v === 'bigint' ? String(v) : v))}\n`)
    if (!scheduled) {
      scheduled = true
      setImmediate(flush).unref()
    }
  }
  process.on('exit', () => {
    if (fd === null) return
    for (const event of last()) write(event)
    write({ type: 'end', events: count })
    flush()
    closeSync(fd)
  })
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]] as const) {
    process.on(signal, () => {
      // Exit like Node would, but only when the app has no handler of its own.
      if (process.listenerCount(signal) > 1) return
      // Let running requests and their jobs finish, or the recording would be incomplete.
      void waitUntilIdle(STOP_LIMIT_MS).then(unfinished => {
        if (unfinished.length) console.error(`rehearse: stopped before this was finished, so its calls are not recorded: ${unfinished.join(', ')}`)
        process.exit(code)
      })
    })
  }
  return { write }
}

const toBuffer = (chunk: unknown, encoding: unknown): Buffer =>
  typeof chunk === 'string'
    ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
    : Buffer.from(chunk as Uint8Array)

function patchHttp(als: AsyncLocalStorage<Context>, writer: Writer, key: string | null) {
  let next = 1
  const emit = http.Server.prototype.emit
  http.Server.prototype.emit = function (this: http.Server, event: string, ...args: any[]) {
    if (event === 'listening') {
      const address = this.address()
      if (address && typeof address === 'object') {
        const listening = () => writer.write({ type: 'listening', port: address.port })
        const gate = process.env.REHEARSE_GATE
        if (key && gate && !gateOpen) {
          gateOpen = true
          openGate(gate, address.address === '::1' ? '::1' : '127.0.0.1', address.port, listening)
        } else listening()
      }
    }
    if (event !== 'request') return emit.call(this, event, ...args)
    const [req, res] = args as [http.IncomingMessage, http.ServerResponse]
    if (key && req.headers[IDLE_HEADER]) {
      const [limit, given] = String(req.headers[IDLE_HEADER]).split('.')
      if (given === key) void waitUntilIdle(Number(limit)).then(unfinished => res.end(JSON.stringify(unfinished)))
      else res.writeHead(403).end()
      return true
    }
    const context: Context = { request: next++, positions: { next: 0 }, location: null }
    if (key) {
      const tag = parseTag(req.headers[REQUEST_HEADER], key)
      delete req.headers[REQUEST_HEADER]
      if (!tag) return emit.call(this, event, ...args) // not sent by the replayer
      setClock(tag.at)
      context.request = tag.request
      context.random = new Randomness(String(tag.request))
    }
    capture(context.request as number, req, res, writer)
    return als.run(context, () => emit.call(this, event, ...args))
  } as typeof emit
}

let gateOpen = false
/** The replayed app has no network, so the replayer reaches it through a socket file. */
function openGate(file: string, host: string, port: number, ready: () => void) {
  net.createServer(outside => {
    const inside = net.connect(port, host)
    outside.pipe(inside).pipe(outside)
    outside.once('error', () => inside.destroy())
    inside.once('error', () => outside.destroy())
  }).listen(file, ready).unref()
}

function capture(request: number, req: http.IncomingMessage, res: http.ServerResponse, writer: Writer) {
  active++
  const started = performance.now()
  writer.write({
    type: 'request', request, at: Date.now(), method: req.method ?? 'GET', url: req.url ?? '/',
    headers: { ...req.headers } as Record<string, string | string[]>,
  })
  const received: Buffer[] = []
  const sent: Buffer[] = []
  let extraHeaders: Record<string, any> = {}

  // `push` sees the body however the app reads it (events, async iteration or pipes).
  const push = req.push
  req.push = function (chunk: any, encoding?: BufferEncoding) {
    if (chunk) received.push(toBuffer(chunk, encoding))
    return push.call(this, chunk, encoding)
  }
  // Headers passed straight to writeHead are not returned by getHeaders().
  const writeHead = res.writeHead as (...a: any[]) => http.ServerResponse
  res.writeHead = function (this: http.ServerResponse, ...args: any[]) {
    const headers = args.find(a => a && typeof a === 'object')
    if (Array.isArray(headers)) {
      for (let i = 0; i + 1 < headers.length; i += 2) extraHeaders[String(headers[i]).toLowerCase()] = headers[i + 1]
    } else if (headers) {
      extraHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    }
    return writeHead.apply(this, args)
  } as typeof res.writeHead
  const write = res.write as (...a: any[]) => boolean
  res.write = function (this: http.ServerResponse, ...args: any[]) {
    if (args[0]) sent.push(toBuffer(args[0], args[1]))
    return write.apply(this, args)
  } as typeof res.write
  const end = res.end as (...a: any[]) => http.ServerResponse
  let ended = false
  res.end = function (this: http.ServerResponse, ...args: any[]) {
    if (!ended && args[0] && typeof args[0] !== 'function') sent.push(toBuffer(args[0], args[1]))
    ended = true
    return end.apply(this, args)
  } as typeof res.end

  res.once('close', () => {
    active--
    writer.write({
      type: 'response', request, status: res.statusCode,
      headers: JSON.parse(JSON.stringify({ ...res.getHeaders(), ...extraHeaders })),
      requestBody: encodeBody(Buffer.concat(received)), body: encodeBody(Buffer.concat(sent)),
      durationMs: performance.now() - started, finished: res.writableFinished,
    })
  })
}

const agentDir = `${import.meta.dirname}${path.sep}`

/** First stack frame that belongs to the app itself. */
function callSite(): string | null {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 40
  const stack = new Error().stack ?? ''
  Error.stackTraceLimit = limit
  for (const line of stack.split('\n').slice(1)) {
    if (line.includes('node_modules') || line.includes('node:') || line.includes(agentDir)) continue
    const match = /\(?((?:file:\/\/)?\/[^()]*?):(\d+):\d+\)?$/.exec(line)
    if (match?.[1]) return `${path.relative(process.cwd(), decodeURI(match[1].replace('file://', '')))}:${match[2]}`
  }
  return null
}

function patchPg(als: AsyncLocalStorage<Context>, writer: Writer) {
  let pg: any
  try {
    pg = createRequire(path.join(process.cwd(), 'package.json'))('pg')
  } catch {
    return // this process doesn't use pg (for example, a package manager)
  }

  const query = pg.Client.prototype.query
  pg.Client.prototype.query = function (this: any, config: any, values?: any, callback?: any) {
    const ctx = als.getStore()
    const started = performance.now()
    // Finding the line is the slowest part of recording, so reuse the one the pool already found.
    // Use it only once: a query made in this one's callback has a line of its own.
    const location = ctx?.location ?? callSite()
    if (ctx) ctx.location = null
    const position = ctx ? ctx.positions.next++ : 0
    const params = Array.isArray(values) ? values : (config?.values ?? [])
    const record = (error: any, result: any) => {
      const results = Array.isArray(result) ? result : [result]
      const rows = results.flatMap(r => r?.rows ?? [])
      writer.write({
        type: 'query', request: ctx?.request ?? null, position,
        sql: typeof config === 'string' ? config : String(config?.text ?? ''), params,
        rows: rows.slice(0, MAX_ROWS), rowCount: result ? results.reduce((n, r) => n + (r?.rowCount ?? 0), 0) : null,
        rowsHash: result ? createHash('sha256').update(JSON.stringify(rows)).digest('hex') : null,
        error: error ? String(error.code ?? error.message) : null,
        durationMs: performance.now() - started, location, ...(ctx?.job ? { job: ctx.job } : {}),
      })
    }
    const finished = ctx ? startWork() : () => {}
    const wrap = (cb: any) => function (this: any, error: any, result: any) {
      record(error, result)
      finished()
      return cb.call(this, error, result)
    }
    if (typeof values === 'function') return query.call(this, config, wrap(values))
    if (typeof callback === 'function') return query.call(this, config, values, wrap(callback))
    const returned = query.call(this, config, values)
    if (typeof returned?.then === 'function') returned.then((r: any) => record(null, r), (e: any) => record(e, null)).finally(finished)
    else finished() // a cursor or stream, which is not recorded
    return returned
  }

  // The pool may start a waiting query from inside another request's callback,
  // so remember who asked and restore it.
  const { connect, query: poolQuery } = pg.Pool.prototype
  pg.Pool.prototype.connect = function (this: any, callback?: any) {
    const ctx = als.getStore()
    if (typeof callback !== 'function' || !ctx) return connect.call(this, callback)
    return connect.call(this, (...args: any[]) => als.run(ctx, () => callback(...args)))
  }
  pg.Pool.prototype.query = function (this: any, ...args: any[]) {
    const ctx = als.getStore()
    if (!ctx) return poolQuery.apply(this, args)
    return als.run({ ...ctx, location: callSite() }, () => poolQuery.apply(this, args))
  }
}

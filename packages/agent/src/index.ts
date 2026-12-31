/**
 * Loaded into the app with `node --import`. Records requests, responses and queries.
 * It must never change what the app does, and never fail silently.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { type AgentEvent, encodeBody, MAX_ROWS, parseTag, REQUEST_HEADER } from '@rehearse/protocol'
import { installClock, installRandomness, Randomness, replayKey, setClock } from './replay.ts'

interface Context { request: number; positions: { next: number }; location: string | null; random?: Randomness }

/** Requests that have not finished yet. */
let active = 0

const file = process.env.REHEARSE_EVENTS
const replaying = process.env.REHEARSE_MODE === 'replay'
if (file) install(file)

function install(file: string) {
  const key = replaying ? replayKey(process.env) : null
  const als = new AsyncLocalStorage<Context>()
  const writer = createWriter(file)
  if (key) {
    if (process.env.REHEARSE_CLOCK) setClock(Number(process.env.REHEARSE_CLOCK))
    installClock()
    installRandomness(() => als.getStore()?.random)
  }
  patchHttp(als, writer, key)
  patchPg(als, writer)
}

type Writer = ReturnType<typeof createWriter>

function createWriter(file: string) {
  let fd: number | null = null
  let buffer: string[] = []
  let scheduled = false
  let count = 0
  const flush = () => {
    scheduled = false
    if (fd === null || !buffer.length) return
    const data = Buffer.from(buffer.join(''))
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
    write({ type: 'end', events: count })
    flush()
    closeSync(fd)
  })
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]] as const) {
    process.on(signal, () => {
      // Exit like Node would, but only when the app has no handler of its own.
      if (process.listenerCount(signal) > 1) return
      // Let running requests finish, or the recording would be incomplete.
      const deadline = Date.now() + 5000
      const check = () => (active === 0 || Date.now() > deadline ? process.exit(code) : setTimeout(check, 20))
      check()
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
      if (address && typeof address === 'object') writer.write({ type: 'listening', port: address.port })
    }
    if (event !== 'request') return emit.call(this, event, ...args)
    const [req, res] = args as [http.IncomingMessage, http.ServerResponse]
    const context: Context = { request: next++, positions: { next: 0 }, location: null }
    if (key) {
      const tag = parseTag(req.headers[REQUEST_HEADER], key)
      delete req.headers[REQUEST_HEADER]
      if (!tag) return emit.call(this, event, ...args) // not sent by the replayer
      setClock(tag.at)
      context.request = tag.request
      context.random = new Randomness(String(tag.request))
    }
    capture(context.request, req, res, writer)
    return als.run(context, () => emit.call(this, event, ...args))
  } as typeof emit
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

const agentFile = import.meta.filename

/** First stack frame that belongs to the app itself. */
function callSite(): string | null {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 40
  const stack = new Error().stack ?? ''
  Error.stackTraceLimit = limit
  for (const line of stack.split('\n').slice(1)) {
    if (line.includes('node_modules') || line.includes('node:') || line.includes(agentFile)) continue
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
        durationMs: performance.now() - started, location,
      })
    }
    const wrap = (cb: any) => function (this: any, error: any, result: any) {
      record(error, result)
      return cb.call(this, error, result)
    }
    if (typeof values === 'function') return query.call(this, config, wrap(values))
    if (typeof callback === 'function') return query.call(this, config, values, wrap(callback))
    const returned = query.call(this, config, values)
    if (typeof returned?.then === 'function') returned.then((r: any) => record(null, r), (e: any) => record(e, null))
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

/**
 * Records calls to outside services. During a replay they never leave: each one goes to
 * Rehearse's stub, through a local socket, and gets the recorded answer.
 */
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { urlToHttpOptions } from 'node:url'
import { type AgentEvent, encodeBody, REQUEST_HEADER, TARGET_HEADER } from '@rehearse/protocol'

export interface Caller { request: number | null; position: number; location: string | null; job?: string }
interface Options {
  /** The stub's socket, or null while recording. */
  stub: string | null
  write: (event: AgentEvent) => void
  caller: () => Caller
  /** Counts work that is still going on. Call the result when it is finished. */
  started: () => () => void
}

const toBuffer = (chunk: any, encoding?: unknown) =>
  typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8') : Buffer.from(chunk)
const plain = (headers: http.OutgoingHttpHeaders | http.IncomingHttpHeaders) =>
  Object.fromEntries(Object.entries(headers).filter(([k, v]) => v !== undefined && !k.startsWith('x-rehearse-')).map(([k, v]) => [k, Array.isArray(v) ? v : String(v)]))

/** Understands every way to call http.request: with a URL, options, or both. */
function parse(args: any[], defaultProtocol: string) {
  let [input, options, callback] = args
  if (typeof input === 'string') input = new URL(input)
  let merged: any
  if (input instanceof URL) {
    if (typeof options === 'function') [options, callback] = [undefined, options]
    merged = { ...urlToHttpOptions(input), ...options }
  } else {
    merged = { ...input }
    callback = options
  }
  const protocol = merged.protocol ?? merged.agent?.protocol ?? defaultProtocol
  const name = String(merged.hostname ?? merged.host ?? 'localhost')
  const port = Number(merged.port ?? merged.defaultPort ?? 0)
  const host = (name.includes(':') ? `[${name}]` : name) + (port && port !== (protocol === 'https:' ? 443 : 80) ? `:${port}` : '')
  return { options: merged, callback, host, url: `${protocol}//${host}${merged.path ?? '/'}` }
}

export function patchOutgoing({ stub, write, caller, started }: Options) {
  const realRequest = http.request
  const tags = (url: string, { request }: Caller) => ({ [TARGET_HEADER]: url, [REQUEST_HEADER]: String(request ?? '') })

  /** Notes what is sent and received, without adding listeners that could change how the app handles errors. */
  function observe(req: http.ClientRequest, url: string, from: Caller) {
    const start = performance.now()
    const finished = started()
    const sent: Buffer[] = []
    const received: Buffer[] = []
    let done = false
    const finish = (res: http.IncomingMessage | null, error: string | null) => {
      if (done) return
      done = true
      write({
        type: 'outgoing', ...from, method: req.method, url, headers: plain(req.getHeaders()), body: encodeBody(Buffer.concat(sent)),
        status: res?.statusCode ?? null, responseHeaders: plain(res?.headers ?? {}), responseBody: encodeBody(Buffer.concat(received)),
        error, durationMs: performance.now() - start,
      })
      finished()
    }
    for (const name of ['write', 'end'] as const) {
      const original = req[name] as (...a: any[]) => any
      let inside = false
      req[name] = function (this: http.ClientRequest, ...args: any[]) {
        if (!inside && args[0] && typeof args[0] !== 'function') sent.push(toBuffer(args[0], args[1]))
        inside = true
        try { return original.apply(this, args) } finally { inside = false }
      } as any
    }
    const emit = req.emit
    req.emit = function (this: http.ClientRequest, event: string, ...args: any[]) {
      if (event === 'response') {
        const res = args[0] as http.IncomingMessage
        const push = res.push
        res.push = function (chunk: any, encoding?: BufferEncoding) {
          if (chunk) received.push(toBuffer(chunk, encoding))
          return push.call(this, chunk, encoding)
        }
        res.once('close', () => finish(res, res.complete ? null : 'ECONNRESET'))
      } else if (event === 'error') finish(null, String(args[0]?.code ?? args[0]?.message))
      else if (event === 'close' && !(req as any).res) finish(null, 'closed')
      return emit.call(this, event, ...args)
    } as typeof emit
    return req
  }

  for (const [module, protocol] of [[http, 'http:'], [https, 'https:']] as const) {
    const real = module.request as (...a: any[]) => http.ClientRequest
    module.request = ((...args: any[]) => {
      const { options, callback, host, url } = parse(args, protocol)
      const from = caller()
      if (!stub) return observe(real(...args), url, from)
      const headers = Array.isArray(options.headers)
        ? Object.fromEntries(Array.from({ length: options.headers.length / 2 }, (_, i) => [options.headers[i * 2], options.headers[i * 2 + 1]]))
        : { ...options.headers }
      const { method, path, auth, timeout, signal } = options
      return observe(realRequest({ method, path, auth, timeout, signal, agent: false, socketPath: stub, headers: { host, ...headers, ...tags(url, from) } }, callback), url, from)
    }) as typeof module.request
    module.get = ((...args: any[]) => {
      const req = (module.request as any)(...args) as http.ClientRequest
      req.end()
      return req
    }) as typeof module.get
  }
  syncBuiltinESMExports()

  const realFetch = globalThis.fetch
  globalThis.fetch = async function fetch(input: any, init?: any) {
    const from = caller()
    const request = new Request(input, init)
    if (!/^https?:/.test(request.url)) return realFetch(request)
    const start = performance.now()
    const finished = started()
    const read = (body: Request | Response) => body.arrayBuffer().then(b => Buffer.from(b), () => Buffer.alloc(0))
    const sent = read(request.clone())
    const save = async (response: Response | null, error: string | null) => {
      const received = response ? await read(response) : Buffer.alloc(0)
      // fetch has already unpacked the body, so these no longer describe it.
      const { 'content-encoding': _, 'content-length': __, ...responseHeaders } = Object.fromEntries(response?.headers ?? [])
      write({
        type: 'outgoing', ...from, method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: encodeBody(await sent),
        status: response?.status ?? null, responseHeaders, responseBody: encodeBody(received), error, durationMs: performance.now() - start,
      })
      finished()
    }
    try {
      const response = stub ? await askStub(request, await read(request.clone()), from) : await realFetch(request, init?.dispatcher ? ({ dispatcher: init.dispatcher } as any) : undefined)
      void save(response.clone(), null)
      return response
    } catch (error: any) {
      void save(null, String(error?.cause?.code ?? error?.name ?? error))
      throw error
    }
  }

  function askStub(request: Request, body: Buffer, from: Caller) {
    return new Promise<Response>((resolve, reject) => {
      const headers = { ...Object.fromEntries(request.headers), host: new URL(request.url).host, 'content-length': body.length, ...tags(request.url, from) }
      realRequest({ method: request.method, path: '/', socketPath: stub as string, agent: false, headers, signal: request.signal }, res => {
        const chunks: Buffer[] = []
        res.on('data', d => chunks.push(d)).once('error', reject).once('end', () => {
          const status = res.statusCode ?? 0
          const received = new Headers()
          for (let i = 0; i < res.rawHeaders.length; i += 2) received.append(res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string)
          const response = new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage, headers: received })
          Object.defineProperty(response, 'url', { value: request.url })
          resolve(response)
        })
      }).once('error', cause => reject(request.signal.aborted ? request.signal.reason : new TypeError('fetch failed', { cause }))).end(body)
    })
  }
}

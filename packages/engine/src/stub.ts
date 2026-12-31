/** Stands in for every outside service. It gives recorded answers and never contacts the real one. */
import http from 'node:http'
import { decodeBody, type Exchange, type OutgoingEvent, REQUEST_HEADER, TARGET_HEADER } from '@rehearse/protocol'
import { type IdMap, urlPattern } from './ids.ts'

const DROP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length'])

export class Stub {
  readonly #server: http.Server
  readonly #calls: Map<number | null, OutgoingEvent[]>
  readonly #used = new Set<OutgoingEvent>()
  readonly #ids: IdMap

  constructor(recording: Exchange[], background: OutgoingEvent[], ids: IdMap) {
    this.#ids = ids
    this.#calls = new Map<number | null, OutgoingEvent[]>(recording.map(e => [e.request.request, e.outgoing]))
    this.#calls.set(null, background)
    this.#server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', d => chunks.push(d)).once('end', () => this.#answer(req, res, Buffer.concat(chunks)))
    })
  }

  listen(socket: string) {
    return new Promise<void>((resolve, reject) => { this.#server.once('error', reject).listen(socket, resolve) })
  }
  close() {
    this.#server.closeAllConnections()
    return new Promise<void>(resolve => { this.#server.close(() => resolve()) })
  }

  /**
   * Finds the recorded call to the same address, in order. If the content is different, the call still gets
   * its answer, and the comparison reports the change.
   */
  #match(request: number | null, method: string, url: string, body: Buffer): OutgoingEvent | undefined {
    const open = (this.#calls.get(request) ?? []).filter(c => !this.#used.has(c) && c.method === method && urlPattern(c.url) === urlPattern(url))
    return open.find(c => {
      const expected = this.#ids.swapCall(c)
      return expected.url === url && expected.body.equals(body)
    }) ?? open[0]
  }

  #answer(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) {
    const url = String(req.headers[TARGET_HEADER])
    const id = req.headers[REQUEST_HEADER]
    const call = this.#match(id ? Number(id) : null, req.method ?? 'GET', url, body)
    if (!call) {
      res.writeHead(502, { 'content-type': 'application/json' })
      return void res.end(JSON.stringify({ error: `rehearse: there is no recorded answer for ${req.method} ${url}` }))
    }
    this.#used.add(call)
    this.#ids.learnCall(call, url, body)
    if (call.status === null) return void res.destroy() // the recorded call failed too
    const headers = Object.fromEntries(Object.entries(call.responseHeaders).filter(([k]) => !DROP.has(k)))
    const answer = this.#ids.swapBody(call.responseHeaders, decodeBody(call.responseBody), call.url)
    res.writeHead(call.status, call.status === 204 || call.status === 304 ? headers : { ...headers, 'content-length': answer.length })
    res.end(answer)
  }
}

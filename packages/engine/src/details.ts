/** What the report shows about one side of a request. Secrets are already hidden. */
import { decodeBody, type Exchange } from '@rehearse/protocol'
import { HIDDEN, type Secrets } from './secrets.ts'

export interface SideDetails {
  status: number
  headers: Record<string, unknown>
  /** Parsed when it is JSON, else text. */
  body: unknown
  durationMs: number
  queries: { sql: string; params: unknown[]; rows: unknown[]; rowCount: number | null; error: string | null; location: string | null; job: string | null; durationMs: number }[]
  calls: { method: string; url: string; body: unknown; status: number | null; answer: unknown; error: string | null; location: string | null; job: string | null }[]
}
export interface RequestDetails { requestBody: unknown; base: SideDetails; candidate: SideDetails }

const MAX_BODY = 200_000

export function detailsOf(base: Exchange, candidate: Exchange, secrets: Secrets): RequestDetails {
  const body = (b: Exchange['response']['body'], headers: Exchange['response']['headers']): unknown => {
    if (b.encoding === 'base64') return `(${decodeBody(b).length} bytes of binary data)`
    if (b.data.length > MAX_BODY) return `(${b.data.length} characters, too long to keep)`
    if (String(headers['content-type'] ?? '').includes('x-www-form-urlencoded')) return secrets.value(Object.fromEntries(new URLSearchParams(b.data)))
    try { return secrets.value(JSON.parse(b.data)) } catch { return secrets.text(b.data) }
  }
  const side = ({ response, queries, outgoing }: Exchange): SideDetails => ({
    status: response.status, headers: secrets.value(response.headers) as Record<string, unknown>, body: body(response.body, response.headers), durationMs: response.durationMs,
    queries: queries.map(q => {
      const hidden = secrets.params(q.sql)
      return {
        sql: secrets.text(q.sql), params: q.params.map((p, i) => (hidden.has(i) && p !== null ? HIDDEN : secrets.value(p))), rows: secrets.value(q.rows) as unknown[],
        rowCount: q.rowCount, error: q.error && secrets.text(q.error), location: q.location, job: q.job ?? null, durationMs: q.durationMs,
      }
    }),
    calls: outgoing.map(c => ({
      method: c.method, url: secrets.text(c.url), body: body(c.body, c.headers), status: c.status, answer: body(c.responseBody, c.responseHeaders),
      error: c.error && secrets.text(c.error), location: c.location, job: c.job ?? null,
    })),
  })
  return { requestBody: body(base.response.requestBody, base.request.headers), base: side(base), candidate: side(candidate) }
}

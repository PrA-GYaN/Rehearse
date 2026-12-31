/** What the report shows about a request that changed. Secrets are already hidden. */
import { decodeBody, type Exchange } from '@rehearse/protocol'
import type { Causes } from './cause.ts'
import { HIDDEN, type Secrets } from './secrets.ts'
import type { Step } from './steps.ts'

export interface SideDetails {
  status: number
  headers: Record<string, unknown>
  /** Parsed when it is JSON, else text. */
  body: unknown
  durationMs: number
}
/** One query or outgoing call. */
export interface StepSide {
  type: Step['type']
  text: string
  /** The query's parameters, or the body that was sent. */
  input: unknown
  /** The rows of a query, or the other service's answer. */
  output: unknown
  /** How many rows there were. More than `output` holds when some were left out. */
  count: number | null
  error: string | null
  location: string | null
  job: string | null
}
export interface StepDetails { base: StepSide | null; candidate: StepSide | null; different: boolean; /** Where both versions first went apart. */ first: boolean }
export interface RequestDetails { requestBody: unknown; base: SideDetails; candidate: SideDetails; steps: StepDetails[] }

const MAX_BODY = 200_000

export function detailsOf(base: Exchange, candidate: Exchange, lined: ReturnType<Causes['stepsOf']>, secrets: Secrets): RequestDetails {
  const body = (b: Exchange['response']['body'], headers: Exchange['response']['headers']): unknown => {
    if (b.encoding === 'base64') return `(${decodeBody(b).length} bytes of binary data)`
    if (b.data.length > MAX_BODY) return `(${b.data.length} characters, too long to keep)`
    if (String(headers['content-type'] ?? '').includes('x-www-form-urlencoded')) return secrets.value(Object.fromEntries(new URLSearchParams(b.data)))
    try { return secrets.value(JSON.parse(b.data)) } catch { return secrets.text(b.data) }
  }
  const side = ({ response }: Exchange): SideDetails =>
    ({ status: response.status, headers: secrets.value(response.headers) as Record<string, unknown>, body: body(response.body, response.headers), durationMs: response.durationMs })
  const step = (s: Step | null): StepSide | null => {
    if (!s) return null
    const about = { type: s.type, text: secrets.text(s.text), location: s.location, job: s.job }
    if (s.type === 'call') {
      const { status = null, body = null, error = null } = s.answer ?? {}
      return { ...about, input: secrets.value((s.input as { body: unknown }).body), output: secrets.value({ status, body }), count: null, error: error && secrets.text(error) }
    }
    const hidden = secrets.params(s.text)
    const { rows, count, error } = s.output as { rows: unknown[]; count: number | null; error: string | null }
    const input = (s.input as unknown[]).map((p, i) => (hidden.has(i) && p !== null ? HIDDEN : secrets.value(p)))
    return { ...about, input, output: secrets.value(rows), count, error: error && secrets.text(error) }
  }
  return {
    requestBody: body(base.response.requestBody, base.request.headers), base: side(base), candidate: side(candidate),
    steps: (lined?.pairs ?? []).map((p, i) => ({ base: step(p.base), candidate: step(p.candidate), different: lined?.different[i] ?? false, first: i === lined?.first })),
  }
}

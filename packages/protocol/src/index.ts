import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const FORMAT_VERSION = 1
/** Rows kept per query. The full result is still covered by `rowCount` and `rowsHash`. */
export const MAX_ROWS = 200
/** Sent by the replayer so the agent knows which recorded request this is, and when it happened. */
export const REQUEST_HEADER = 'x-rehearse-request'
export interface ReplayTag { request: number; at: number }
export const formatTag = ({ request, at }: ReplayTag, key: string) => `${request}.${at}.${key}`
/** Returns null when the header is missing or was not sent by our replayer. */
export function parseTag(header: unknown, key: string): ReplayTag | null {
  const match = /^(\d+)\.(\d+)\.(\w+)$/.exec(String(header))
  return match && match[3] === key ? { request: Number(match[1]), at: Number(match[2]) } : null
}

export interface Body {
  encoding: 'utf8' | 'base64'
  data: string
}

export interface ListeningEvent { type: 'listening'; port: number }
export interface RequestEvent {
  type: 'request'
  request: number
  at: number
  method: string
  url: string
  headers: Record<string, string | string[]>
}
export interface ResponseEvent {
  type: 'response'
  request: number
  status: number
  headers: Record<string, string | string[]>
  requestBody: Body
  body: Body
  durationMs: number
  /** False when the connection closed before the response was finished. */
  finished: boolean
}
export interface QueryEvent {
  type: 'query'
  request: number | null
  position: number
  sql: string
  params: unknown[]
  rows: unknown[]
  rowCount: number | null
  rowsHash: string | null
  error: string | null
  durationMs: number
  /** `file:line`, relative to the app's folder. */
  location: string | null
}
/** Last event of a clean recording. If it is missing or `events` is wrong, something was lost. */
export interface EndEvent { type: 'end'; events: number }

export type AgentEvent = ListeningEvent | RequestEvent | ResponseEvent | QueryEvent | EndEvent

export interface RecordingMeta {
  version: number
  name: string
  startedAt: string
  command: string[]
  /** App folder, relative to the repository root. */
  appDir: string
  commit: string | null
}

export interface Exchange {
  request: RequestEvent
  response: ResponseEvent
  queries: QueryEvent[]
}

export class IncompleteRecordingError extends Error {
  override name = 'IncompleteRecordingError'
}

export const encodeBody = (buf: Buffer): Body => {
  const text = buf.toString('utf8')
  return Buffer.from(text, 'utf8').equals(buf)
    ? { encoding: 'utf8', data: text }
    : { encoding: 'base64', data: buf.toString('base64') }
}
export const decodeBody = (body: Body): Buffer => Buffer.from(body.data, body.encoding)

/** Reads every whole line. A half-written last line is ignored here and caught by the end event. */
export function readEvents(file: string): AgentEvent[] {
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as AgentEvent)
}

/** Joins events into exchanges, in arrival order. Throws if any event is missing. */
export function toExchanges(events: AgentEvent[]): Exchange[] {
  const end = events.at(-1)
  if (end?.type !== 'end') throw new IncompleteRecordingError('the app stopped before the recording was finished')
  if (end.events !== events.length - 1) {
    throw new IncompleteRecordingError(`expected ${end.events} events but found ${events.length - 1}`)
  }
  const responses = new Map<number, ResponseEvent>()
  const queries = new Map<number, QueryEvent[]>()
  for (const e of events) {
    if (e.type === 'response') responses.set(e.request, e)
    if (e.type === 'query' && e.request !== null) {
      const list = queries.get(e.request) ?? []
      list.push(e)
      queries.set(e.request, list)
    }
  }
  return events
    .filter(e => e.type === 'request')
    .map(request => {
      const response = responses.get(request.request)
      if (!response) throw new IncompleteRecordingError(`request ${request.request} has no response`)
      return {
        request,
        response,
        queries: (queries.get(request.request) ?? []).sort((a, b) => a.position - b.position),
      }
    })
}

export const recordingFiles = (dir: string) => ({
  meta: path.join(dir, 'meta.json'),
  events: path.join(dir, 'events.ndjson'),
  snapshot: path.join(dir, 'snapshot.dump'),
})

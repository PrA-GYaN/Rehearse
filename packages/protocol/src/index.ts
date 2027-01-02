import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { openLine } from './crypto.ts'

export * from './crypto.ts'

export const FORMAT_VERSION = 3
/** Rows kept per query. The full result is still covered by `rowCount` and `rowsHash`. */
export const MAX_ROWS = 200
/** Sent by the replayer so the agent knows which recorded request this is, and when it happened. */
export const REQUEST_HEADER = 'x-rehearse-request'
/** Asks the agent to answer once the work started by earlier requests is finished: `<limit in ms>.<key>`. */
export const IDLE_HEADER = 'x-rehearse-idle'
/** The real address of an outgoing call that was redirected to the stub. */
export const TARGET_HEADER = 'x-rehearse-target'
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
  /** The background job that made this query. */
  job?: string
}
/** A call from the app to another service, with its answer. */
export interface OutgoingEvent {
  type: 'outgoing'
  request: number | null
  position: number
  method: string
  url: string
  headers: Record<string, string | string[]>
  body: Body
  /** Null when no answer came back. `error` then says why. */
  status: number | null
  responseHeaders: Record<string, string | string[]>
  responseBody: Body
  error: string | null
  durationMs: number
  location: string | null
  job?: string
}
/** One attempt at a background job, linked to the request that started it. */
export interface JobEvent { type: 'job'; request: number | null; name: string; failed: boolean; durationMs: number; /** Where it was queued. */ location?: string | null }
/** Which parts of the app's own files ran during a replay. Inner ranges count more than outer ones. */
export interface CoverageEvent {
  type: 'coverage'
  files: { /** Relative to the app's folder. */ file: string; url: string; ranges: { start: number; end: number; ran: boolean; name?: string }[] }[]
}
/** What the agent needs to note values: the wrapped code of each changed file, and the requests to do it for. */
export interface TracePlan { requests: number[]; files: Record<string, { /** The code as it is on disk. */ text: string; code: string }> }
/** The values that wrapped code had, in the order in which they were made. */
export interface TraceEvent {
  type: 'trace'
  values: { /** Null while the app was starting. */ request: number | null; /** How many queries and calls the request had made before. */ step: number; site: number; value: unknown; /** False when part of the value was left out. */ exact: boolean }[]
  /** Requests with too many values to keep them all. */
  cut: (number | null)[]
}
/** Last event of a clean recording. If it is missing or `events` is wrong, something was lost. */
export interface EndEvent { type: 'end'; events: number }

export type AgentEvent = ListeningEvent | RequestEvent | ResponseEvent | QueryEvent | OutgoingEvent | JobEvent | CoverageEvent | TraceEvent | EndEvent

export interface RecordingMeta {
  version: number
  name: string
  startedAt: string
  command: string[]
  /** App folder, relative to the repository root. */
  appDir: string
  commit: string | null
  /** With the user's key, this gives the key of the recording. */
  salt: string
  keyCheck: string
}

export interface Exchange {
  request: RequestEvent
  response: ResponseEvent
  queries: QueryEvent[]
  outgoing: OutgoingEvent[]
  jobs: JobEvent[]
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

/**
 * Reads every whole line. A half-written last line is ignored here and caught by the end event.
 * With a key, each line is encrypted and holds one or more events.
 */
export function readEvents(file: string, key?: Buffer): AgentEvent[] {
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean)
  return (key ? lines.flatMap((line, i) => openLine(key, line, i).split('\n').filter(Boolean)) : lines)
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
  for (const e of events) if (e.type === 'response') responses.set(e.request, e)
  const queries = Map.groupBy(events.filter(e => e.type === 'query'), e => e.request)
  const outgoing = Map.groupBy(events.filter(e => e.type === 'outgoing'), e => e.request)
  const jobs = Map.groupBy(events.filter(e => e.type === 'job'), e => e.request)
  return events
    .filter(e => e.type === 'request')
    .map(request => {
      const response = responses.get(request.request)
      if (!response) throw new IncompleteRecordingError(`request ${request.request} has no response`)
      return {
        request,
        response,
        queries: (queries.get(request.request) ?? []).sort((a, b) => a.position - b.position),
        outgoing: (outgoing.get(request.request) ?? []).sort((a, b) => a.position - b.position),
        jobs: jobs.get(request.request) ?? [],
      }
    })
}

export const recordingFiles = (dir: string) => ({
  meta: path.join(dir, 'meta.json'),
  events: path.join(dir, 'events.ndjson'),
  snapshot: path.join(dir, 'snapshot.dump'),
})

import { describe, expect, it } from 'vitest'
import { type AgentEvent, decodeBody, encodeBody, IncompleteRecordingError, toExchanges } from './index.ts'

const body = encodeBody(Buffer.from(''))
const request = (n: number): AgentEvent => ({ type: 'request', request: n, at: n, method: 'GET', url: '/', headers: {} })
const response = (n: number): AgentEvent => ({ type: 'response', request: n, status: 200, headers: {}, requestBody: body, body, durationMs: 1, finished: true })
const query = (n: number, position: number): AgentEvent => ({
  type: 'query', request: n, position, sql: `q${position}`, params: [], rows: [], rowCount: 0, rowsHash: null, error: null, durationMs: 1, location: null,
})

describe('toExchanges', () => {
  it('joins overlapping requests, in arrival order', () => {
    const events = [request(1), request(2), query(2, 0), response(2), query(1, 1), query(1, 0), response(1)]
    const result = toExchanges([...events, { type: 'end', events: events.length }])
    expect(result.map(e => e.request.request)).toEqual([1, 2])
    expect(result[0]?.queries.map(q => q.sql)).toEqual(['q0', 'q1'])
  })
  it('refuses a recording that lost events', () => {
    expect(() => toExchanges([request(1), response(1)])).toThrow(IncompleteRecordingError)
    expect(() => toExchanges([request(1), response(1), { type: 'end', events: 3 }])).toThrow(IncompleteRecordingError)
    expect(() => toExchanges([request(1), { type: 'end', events: 1 }])).toThrow(IncompleteRecordingError)
  })
})

it('keeps text and binary bodies unchanged', () => {
  for (const b of [Buffer.from('héllo'), Buffer.from([0xff, 0x00, 0xfe])]) expect(decodeBody(encodeBody(b)).equals(b)).toBe(true)
})

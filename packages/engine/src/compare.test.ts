import type { ResponseEvent } from '@rehearse/protocol'
import { describe, expect, it } from 'vitest'
import { compareResponses, compareValues } from './compare.ts'

const diff = (a: unknown, b: unknown) => compareValues(a, b).differences
const response = (over: Partial<ResponseEvent>): ResponseEvent => ({
  type: 'response', request: 1, status: 200, headers: { 'content-type': 'application/json' },
  requestBody: { encoding: 'utf8', data: '' }, body: { encoding: 'utf8', data: '{}' }, durationMs: 1, finished: true, ...over,
})

describe('compareValues', () => {
  it('finds nothing in equal values, whatever the key order', () => {
    expect(diff({ a: 1, b: [null, { c: 'x' }] }, { b: [null, { c: 'x' }], a: 1 })).toEqual([])
  })
  it('reports the exact path of a changed value', () => {
    expect(diff({ items: [{ total: 2698 }] }, { items: [{ total: 2697 }] }))
      .toEqual([{ path: '$.items[0].total', kind: 'changed', base: 2698, candidate: 2697 }])
  })
  it('tells null, missing and zero apart', () => {
    expect(diff({ a: null }, {})).toEqual([{ path: '$.a', kind: 'missing', base: null }])
    expect(diff({}, { a: null })).toEqual([{ path: '$.a', kind: 'added', candidate: null }])
    expect(diff({ a: null }, { a: 0 })).toHaveLength(1)
  })
  it('sees a type change', () => {
    expect(diff({ id: 1 }, { id: '1' })).toHaveLength(1)
    expect(diff({ a: [] }, { a: {} })).toHaveLength(1)
  })
  it('treats list order and length as differences', () => {
    expect(diff([1, 2], [2, 1])).toHaveLength(2)
    expect(diff([1, 2], [1])).toEqual([{ path: '$[1]', kind: 'missing', base: 2 }])
  })
  it('ignores close timestamps, and says so', () => {
    const r = compareValues({ at: '2026-12-27T10:00:00.001Z' }, { at: '2026-12-27T10:00:00.450Z' })
    expect(r.differences).toEqual([])
    expect(r.ignored).toHaveLength(1)
  })
  it('reports timestamps that are far apart, or in another format', () => {
    expect(diff('2026-12-27T10:00:00Z', '2026-12-27T11:00:00Z')).toHaveLength(1)
    expect(diff('2026-12-27T10:00:00Z', '2026-12-27')).toHaveLength(1)
  })
})

describe('compareResponses', () => {
  it('compares status, chosen headers and body', () => {
    const r = compareResponses(response({}), response({ status: 500, headers: { 'content-type': 'text/html' }, body: { encoding: 'utf8', data: 'oops' } }))
    expect(r.differences.map(d => d.path)).toEqual(['status', 'header.content-type', '$'])
  })
  it('handles invalid JSON as text', () => {
    const bad = { encoding: 'utf8' as const, data: '{' }
    expect(compareResponses(response({ body: bad }), response({ body: bad })).differences).toEqual([])
  })
})

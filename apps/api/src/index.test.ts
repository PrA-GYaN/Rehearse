import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Results } from '@rehearse/results'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createApi } from './index.ts'

const side = { status: 200, headers: {}, body: { a: 1 }, durationMs: 1 }
const cause = (key: string) => ({ kind: 'different-query' as const, key, at: { request: 1, what: `select ${key}`, base: 'a.ts:1', candidate: 'a.ts:2' }, after: null, text: `about ${key}` })
const changed = (p: string) => ({ path: p, kind: 'changed' as const, base: null, candidate: 2 })
const rehearsal: Parameters<Results['finish']>[1] = {
  total: 300, fidelity: { matched: 300, total: 300, mismatches: [] }, background: [], unfinished: 0, candidateStopped: null, linesFailed: null, unstable: [], coverage: null, extraQueries: [],
  database: { differences: [changed('orders #1.total')], ignored: [{ path: 'orders #1.at', reason: 'time' }, { path: 'orders #2.at', reason: 'time' }], schemaChanges: ['table x added'] },
  results: Array.from({ length: 300 }, (_, i) => ({ request: i + 1, method: 'GET', url: `/orders/${i + 1}?q=100%`, route: 'GET /orders/*', swapped: 0, ignored: [], differences: i < 3 ? [changed('$.a'), { path: '$.b', kind: 'missing' as const, base: false }] : [] })),
  findings: [
    { cause: cause('one'), requests: [1, 2], knockOn: [], example: 1, changes: [{ route: 'GET /orders/*', field: '$.a', kind: 'changed', count: 2 }] },
    { cause: { ...cause('two'), kind: 'unknown' }, requests: [], knockOn: [3], example: null, changes: [] },
  ],
  details: new Map([[1, { requestBody: null, base: side, candidate: { ...side, body: { a: 2 } }, steps: [] }]]),
}

const dir = mkdtempSync(path.join(tmpdir(), 'rehearse-api-'))
const file = path.join(dir, 'sub/results.db')
let results: Results
let api: ReturnType<typeof createApi>
const get = async (url: string, headers = {}) => { const r = await api.inject({ url: `/api${url}`, headers: { host: 'localhost:4000', ...headers } }); return { status: r.statusCode, body: r.json() } }
beforeAll(() => {
  const writer = new Results(file)
  writer.finish(writer.start({ recording: 'r', base: 'main', candidate: 'b' }), rehearsal)
  writer.fail(writer.start({ recording: 'r', base: 'main', candidate: 'broken' }), 'cannot start')
  writer.close()
  results = new Results(file, { readOnly: true })
  api = createApi(results)
})
afterAll(async () => { await api.close(); results.close(); rmSync(dir, { recursive: true, force: true }) })

it('lists rehearsals, newest first, with failed ones marked', async () => {
  const { body } = await get('/rehearsals')
  expect(body.items.map((r: any) => [r.id, r.status, r.error, r.changed])).toEqual([[2, 'failed', 'cannot start', null], [1, 'done', null, 3]])
  expect((await get('/rehearsals/1')).body).toMatchObject({ total: 300, reliable: true, findingCount: 2, summary: { schemaChanges: ['table x added'], databaseDifferences: 1 } })
})
it('filters and searches findings', async () => {
  expect((await get('/rehearsals/1/findings')).body.items.map((f: any) => f.cause.key)).toEqual(['one', 'two'])
  expect((await get('/rehearsals/1/findings?kind=unknown')).body.total).toBe(1)
  expect((await get('/rehearsals/1/findings?search=select%20one')).body.total).toBe(1)
  expect((await get('/findings/1/differences?limit=3')).body).toMatchObject({ total: 4, items: [{ requestNo: 1, path: '$.a', base: null, candidate: 2 }, { path: '$.b', base: false }, { requestNo: 2 }] })
})
it('returns requests in pages, and searches for the text itself', async () => {
  const { body } = await get('/rehearsals/1/requests?limit=2&offset=298')
  expect([body.total, body.items.map((r: any) => r.no)]).toEqual([300, [299, 300]])
  expect((await get('/rehearsals/1/requests?changed=true')).body.total).toBe(3)
  expect((await get('/rehearsals/1/requests?finding=2')).body.items).toMatchObject([{ no: 3, knockOn: true }])
  expect((await get(`/rehearsals/1/requests?search=${encodeURIComponent('/12?q=100%')}`)).body.total).toBe(1)
  expect((await get(`/rehearsals/1/requests?search=${encodeURIComponent('1_0')}`)).body.total).toBe(0)
})
it('shows both sides of a request, with its cause', async () => {
  const { body } = await get('/rehearsals/1/requests/1')
  expect(body).toMatchObject({ no: 1, cause: { key: 'one' }, details: { base: { body: { a: 1 } }, candidate: { body: { a: 2 } } } })
  expect(body.differences).toHaveLength(2)
  expect((await get('/rehearsals/1/requests/9')).body).toMatchObject({ changed: false, cause: null, details: null, differences: [] })
})
it('lists what was ignored, and what is different in the database', async () => {
  expect((await get('/rehearsals/1/ignored')).body.items).toEqual([{ route: 'database', field: 'orders.at', reason: 'time', count: 2 }])
  expect((await get('/rehearsals/1/database')).body.items).toEqual([changed('orders #1.total')])
})
it('answers mistakes clearly', async () => {
  for (const url of ['/rehearsals/99', '/rehearsals/1/requests/999', '/findings/99', '/nothing']) expect((await get(url)).status).toBe(404)
  for (const url of ['/rehearsals/x', '/rehearsals/1/requests?limit=9999', '/rehearsals/1/findings?kind=no']) expect((await get(url)).status).toBe(400)
})
it('only answers on this computer, and never changes anything', async () => {
  expect((await get('/rehearsals', { host: 'evil.example' })).status).toBe(403)
  expect((await api.inject({ method: 'POST', url: '/api/rehearsals', headers: { host: 'localhost' } })).statusCode).toBe(404)
  expect(() => results.start({ recording: 'r', base: 'a', candidate: 'b' })).toThrow('readonly')
  expect(statSync(file).mode & 0o777).toBe(0o600)
})

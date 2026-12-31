import { encodeBody, type Exchange, type QueryEvent } from '@rehearse/protocol'
import { describe, expect, it } from 'vitest'
import { Causes, group } from './cause.ts'
import { findKnockOns } from './knock-on.ts'
import { fieldOf } from './rules.ts'
import { lineUp, stepsOf, tablesIn } from './steps.ts'

type Q = Partial<QueryEvent> & { sql: string }
let position = 0
const query = (sql: string, params: unknown[] = [], rows: unknown[] = [], over: Partial<QueryEvent> = {}): Q => ({ sql, params, rows, rowCount: rows.length, error: null, location: `src/app.ts:${sql.length}`, position: position++, ...over })
const exchange = (request: number, queries: Q[] = [], over: { status?: number; method?: string; url?: string; body?: unknown; sent?: unknown; jobs?: string[]; calls?: [string, unknown][] } = {}): Exchange => ({
  request: { type: 'request', request, at: 0, method: over.method ?? 'POST', url: over.url ?? '/x', headers: { 'content-type': 'application/json' } },
  response: { type: 'response', request, status: over.status ?? 200, headers: { 'content-type': 'application/json' }, requestBody: encodeBody(Buffer.from(JSON.stringify(over.sent ?? null))), body: encodeBody(Buffer.from(JSON.stringify(over.body ?? null))), durationMs: 1, finished: true },
  queries: queries as QueryEvent[],
  outgoing: (over.calls ?? []).map(([url, body]) => ({ method: 'POST', url, body: encodeBody(Buffer.from(JSON.stringify(body))), location: 'src/services.ts:9', position: position++ })) as unknown as Exchange['outgoing'],
  jobs: (over.jobs ?? []).map(name => ({ type: 'job', request, name, failed: false, durationMs: 1, location: 'src/jobs.ts:5' })),
})
const causes = (pairs: [Exchange, Exchange][], migrated = false) => new Causes(pairs.map(([base, candidate]) => ({ request: base.request.request, base, candidate })), () => null, migrated)
const one = (base: Exchange, candidate: Exchange, migrated = false) => causes([[base, candidate]], migrated).of(base.request.request)

const LINES = 'select * from cart_items where cart_id = $1'
const ORDER = 'insert into orders(total) values ($1)'

describe('lining up', () => {
  const texts = (a: Q[], b: Q[]) => lineUp(stepsOf(exchange(1, a)), stepsOf(exchange(1, b))).map(p => [p.base?.text ?? null, p.candidate?.text ?? null])
  it('ignores layout, capitals and transactions, but not text in quotes', () => {
    expect(stepsOf(exchange(1, [query('begin'), query("SELECT a\n  FROM t WHERE b = 'X  y' ;"), query('commit')])).map(s => s.print)).toEqual(["select a from t where b='X  y'"])
  })
  it('pairs equal steps around extra and missing ones', () => {
    expect(texts([query('select 1 from a'), query('select 2 from b')], [query('select 1 from a'), query('select 3 from c'), query('select 2 from b')]))
      .toEqual([['select 1 from a', 'select 1 from a'], [null, 'select 3 from c'], ['select 2 from b', 'select 2 from b']])
  })
  it('pairs a query with its changed version', () => {
    expect(texts([query('select a from t'), query('delete from u')], [query('select b from t'), query('delete from u')])[0]).toEqual(['select a from t', 'select b from t'])
    expect(texts([query('select a from t')], [query('delete from t')])).toHaveLength(2)
  })
  it('keeps every step once, whatever the order', () => {
    const [a, b] = [['1', '2', '3', '4'], ['4', '2', '5', '1']].map(l => (l as string[]).map(n => query(`select ${n} from t${n}`))) as [Q[], Q[]]
    const pairs = lineUp(stepsOf(exchange(1, a)), stepsOf(exchange(1, b)))
    expect(pairs.flatMap(p => p.base?.text ?? [])).toEqual(a.map(q => q.sql))
    expect(pairs.flatMap(p => p.candidate?.text ?? [])).toEqual(b.map(q => q.sql))
  })
  it('finds the tables of a query', () => {
    expect(tablesIn('select * from public."orders" o join refunds r on true')).toEqual(['orders', 'refunds'])
    expect(tablesIn('update accounts set a = 1')).toEqual(['accounts'])
  })
})

describe('causes', () => {
  it('same data, other values saved: blames the code in between', () => {
    const cause = one(exchange(1, [query(LINES, [1], [{ p: 5 }]), query(ORDER, [100])]), exchange(1, [query(LINES, [1], [{ p: 5 }]), query(ORDER, [101])]))
    expect(cause).toMatchObject({ kind: 'different-result', at: { what: ORDER }, after: { what: LINES } })
  })
  it('same data, other answer: blames the code after the last query', () => {
    const cause = one(exchange(1, [query(LINES, [1], [{ p: 5 }])], { body: 1 }), exchange(1, [query(LINES, [1], [{ p: 5 }])], { body: 2 }))
    expect(cause).toMatchObject({ kind: 'different-result', at: null, after: { what: LINES } })
  })
  it('does not count the steps of a job as the last one before the answer', () => {
    const steps = () => [query(LINES), query('select 1 from emails', [], [], { job: 'mail' })]
    expect(one(exchange(1, steps()), exchange(1, steps())).after?.what).toBe(LINES)
  })
  it('sees a changed query, and one that asks for something else', () => {
    expect(one(exchange(1, [query('select a from t', [], [1])]), exchange(1, [query('select b from t', [], [2])]))).toMatchObject({ kind: 'different-query', at: { what: 'select b from t' } })
    expect(one(exchange(1, [query('select a from t limit $1', [3], [1])]), exchange(1, [query('select a from t limit $1', [6], [2])]))).toMatchObject({ kind: 'different-query' })
  })
  it('looks past a query that was rewritten without effect', () => {
    const cause = one(exchange(1, [query('select a from t', [], [1]), query(ORDER, [1])]), exchange(1, [query('select t.a from t', [], [1]), query(ORDER, [2])]))
    expect(cause).toMatchObject({ kind: 'different-result', at: { what: ORDER } })
  })
  it('sees missing and extra writes, calls and jobs', () => {
    expect(one(exchange(1, [query('delete from t')]), exchange(1))).toMatchObject({ kind: 'missing-or-extra', at: { what: 'delete from t', candidate: null } })
    expect(one(exchange(1, [], { calls: [['http://pay/charges', 1]] }), exchange(1, [], { calls: [['http://pay/charges', 1], ['http://pay/charges', 1]] }))).toMatchObject({ kind: 'missing-or-extra', at: { what: 'POST http://pay/charges', candidate: 'src/services.ts:9' } })
    expect(one(exchange(1, [], { jobs: ['mail'] }), exchange(1, [], { jobs: ['mail', 'mail'] }))).toMatchObject({ kind: 'missing-or-extra', at: { what: 'job mail', candidate: 'src/jobs.ts:5' } })
  })
  it('follows different data back to the request that wrote it', () => {
    const read = (total: number) => query('select * from orders', [], [{ total }])
    const all = causes([[exchange(1, [query(ORDER, [100])]), exchange(1, [query(ORDER, [101])])], [exchange(2, [read(100)]), exchange(2, [read(101)])]])
    expect(all.of(2)).toBe(all.of(1))
    expect(all.ofRow('orders #5.total')).toBe(all.of(1))
  })
  it('blames the write that had an effect, not an earlier one that was only worded differently', () => {
    const write = (sql: string, phone: string | null) => query(sql, ['acc-1'], [{ id: 'acc-1', phone }])
    const [old, changed] = ['update accounts set phone = $2 where id = $1', 'update accounts set phone = coalesce($2, phone) where id = $1']
    const all = causes([[exchange(1, [write(old, '555')]), exchange(1, [write(changed, '555')])], [exchange(2, [write(old, null)]), exchange(2, [write(changed, '555')])]])
    expect(all.ofRow('accounts #acc-1.phone')).toBe(all.of(2))
    expect(all.of(2)).toMatchObject({ kind: 'different-query', at: { what: changed } })
  })
  it('blames a migration only when one ran and no request wrote the data', () => {
    const [a, b] = [exchange(1, [query('select * from products', [], [1])]), exchange(1, [query('select * from products', [], [2])])]
    expect(one(a, b, true)).toMatchObject({ kind: 'different-data', key: 'migration' })
    expect(one(a, b)).toMatchObject({ kind: 'different-data', text: expect.stringContaining('is not known') })
  })
  it('does not blame the steps that are missing after a failure', () => {
    const cause = one(exchange(1, [query(LINES), query(ORDER, [1])]), exchange(1, [query(LINES)], { status: 500 }))
    expect(cause).toMatchObject({ kind: 'different-result', at: null, after: { what: LINES }, text: expect.stringContaining('failed after') })
  })
  it('says so when the cause is unknown', () => {
    expect(causes([]).ofRow('stock #1.count').kind).toBe('unknown')
    expect(causes([]).of(9).kind).toBe('unknown')
    const cause = one(exchange(1, [query('update t set a = 1')], { body: 1 }), exchange(1, [query('update t set a = 2')], { body: 2 }))
    expect(cause.kind).toBe('unknown')
  })
})

describe('findings', () => {
  const recorded = [
    exchange(1, [query('insert into orders(a) values (1) returning id', [], [{ id: 5 }])], { url: '/carts/3/checkout', status: 201, body: { id: 5, total: 10 } }),
    exchange(2, [], { method: 'GET', url: '/orders/5', body: { id: 5 } }),
    exchange(3, [], { method: 'GET', url: '/products/5', body: { id: 5 } }),
    exchange(4, [], { url: '/refunds', sent: { orderId: 5 }, status: 201, body: { id: 70 } }),
    exchange(5, [], { method: 'GET', url: '/refunds/70', body: { id: 70 } }),
  ]
  const outcomes = [500, 404, 404, 404, 404].map((status, i) => ({ recorded: recorded[i] as Exchange, status, baseStatus: 200, changed: true }))
  it('marks requests that need something an earlier failure did not create, also through others', () => {
    expect([...findKnockOns(outcomes)]).toEqual([[2, 1], [4, 1], [5, 1]])
  })
  it('does not mark requests that did not change, or when nothing failed', () => {
    expect(findKnockOns(outcomes.map((o, i) => ({ ...o, changed: i === 0 }))).size).toBe(0)
    expect(findKnockOns(outcomes.map(o => ({ ...o, status: 200 }))).size).toBe(0)
  })
  it('puts differences with one cause in one finding, with the simplest example', () => {
    const run = (n: number) => [exchange(n, [query(ORDER, [1])]), exchange(n, [query(ORDER, [2])])] as [Exchange, Exchange]
    const change = (path: string) => ({ path, kind: 'changed' as const, base: 1, candidate: 2 })
    const result = (request: number, ...paths: string[]) => ({ request, route: 'POST /x', differences: paths.map(change), ignored: [] })
    const findings = group({
      results: [result(1, '$.items[0].a', '$.items[1].a'), result(2, '$.items[0].a'), result(3, 'status')], database: [change('orders #1.total')], background: [],
      causes: causes([run(1), run(2), run(3)]), knockOns: new Map([[3, 1]]), fieldOf,
    })
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      requests: [1, 2], knockOn: [3], example: 2,
      changes: [{ route: 'POST /x', field: '$.items[].a', count: 3 }, { route: 'database', field: 'orders.total', count: 1 }],
    })
  })
})

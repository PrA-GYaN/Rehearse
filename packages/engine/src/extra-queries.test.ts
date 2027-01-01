import type { Exchange } from '@rehearse/protocol'
import { expect, it } from 'vitest'
import { findExtraQueries } from './extra-queries.ts'

const exchange = (...queries: string[]) => ({ queries: queries.map((sql, position) => ({ sql, position, params: [], rows: [], rowCount: 0, error: null, location: 'src/a.ts:1' })), outgoing: [] }) as unknown as Exchange
const times = (n: number, sql: string) => Array.from({ length: n }, () => sql)
const list = 'select * from carts', one = 'select * from products where id = $1'
const check = (...sides: [base: string[], candidate: string[]][]) => findExtraQueries(sides.map(([a, b], i) => ({ request: i + 1, route: 'GET /carts', base: exchange(...a), candidate: exchange(...b) })))

it('finds a query that now runs for every row, and shows the request where it is worst', () => {
  expect(check([[list], [list, ...times(3, one)]], [[list], [list, ...times(40, one)]], [[list], [list]])).toEqual([
    { route: 'GET /carts', query: one, location: 'src/a.ts:1', times: 40, timesBefore: 0, total: 41, totalBefore: 1, example: 2, requests: 2 },
  ])
})
it('keeps quiet when a query is split, reworded or was already repeated', () => {
  const other = 'select id from products where id = $1'
  expect(check(
    [[list], [list, one]], [[list], [list, one, one]],
    [[list, ...times(5, one)], [list, ...times(5, other)]], [times(5, one), times(6, one)], [times(5, one), [list]],
    [[list], ['begin', list, 'commit', 'select * from pgboss.job', 'select * from pgboss.job']],
  )).toEqual([])
})

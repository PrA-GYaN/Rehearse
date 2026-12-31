import type { ResponseEvent } from '@rehearse/protocol'
import { describe, expect, it } from 'vitest'
import { type Comparison, compareResponses, type Difference } from './compare.ts'
import { checkConfig, fieldOf, isProtected, Rules, routeOf } from './rules.ts'

const changed = (path: string, base: unknown, candidate: unknown): Difference => ({ path, kind: 'changed', base, candidate })
const comparison = (...differences: Difference[]): Comparison => ({ differences, ignored: [] })

it('names routes and fields without IDs and list positions', () => {
  expect(routeOf('POST', '/carts/6/checkout?x=1')).toBe('POST /carts/*/checkout')
  expect(routeOf('GET', '/')).toBe('GET /')
  expect(fieldOf('$.items[3].tags[0]')).toBe('$.items[].tags[]')
  expect(fieldOf('orders #12.created_at')).toBe('orders.created_at')
  expect(fieldOf('call POST http://127.0.0.1:80/charges/55.body.items[1].at')).toBe('call POST http://127.0.0.1:80/charges/*.body.items[].at')
})

describe('noise', () => {
  it('ignores a field that changes by itself, on that route only', () => {
    const rules = new Rules()
    expect(rules.learnNoise('GET /a', [changed('$[0].took_ms', 1, 2)])).toEqual([])
    const r = rules.apply('GET /a', comparison(changed('$[7].took_ms', 5, 9), changed('$[7].name', 'x', 'y')))
    expect(r.differences.map(d => d.path)).toEqual(['$[7].name'])
    expect(r.ignored).toEqual([{ path: '$[7].took_ms', reason: 'also changes when the old version is replayed twice' }])
    expect(rules.apply('GET /b', comparison(changed('$[7].took_ms', 5, 9))).differences).toHaveLength(1)
  })
  it('still reports a noisy field that is gone, empty or of another type', () => {
    const rules = new Rules()
    rules.learnNoise('GET /a', [changed('$.took_ms', 1, 2)])
    const found = [changed('$.took_ms', 1, '2'), changed('$.took_ms', 1, null), { path: '$.took_ms', kind: 'missing' as const, base: 1 }]
    expect(rules.apply('GET /a', comparison(...found)).differences).toEqual(found)
  })
  it('never ignores money, quantities, statuses or fields the user protects', () => {
    const rules = new Rules({ protect: ['points'] })
    const found = [changed('$.total_cents', 1, 2), changed('$.items[0].quantity', 1, 2), changed('status', 200, 500), changed('$.points', 1, 2)]
    expect(rules.learnNoise('GET /a', found)).toEqual(found)
    expect(rules.apply('GET /a', comparison(...found)).differences).toEqual(found)
    expect(isProtected('$.created_at')).toBe(false)
  })
})

describe('user rules', () => {
  it('ignores a value, and shows the reason', () => {
    const rules = new Rules({ ignore: [{ route: 'GET /a', field: '$.version', reason: 'build number' }] })
    expect(rules.apply('GET /a', comparison(changed('$.version', '1', '2')))).toEqual({ differences: [], ignored: [{ path: '$.version', reason: 'your rule: build number' }] })
    expect(rules.apply('GET /b', comparison(changed('$.version', '1', '2'))).differences).toHaveLength(1)
  })
  it('ignores the order of a list, but not its contents', () => {
    const response = (body: unknown) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: { encoding: 'utf8', data: JSON.stringify(body) } }) as unknown as ResponseEvent
    const unordered = new Rules({ unordered: [{ field: '$.tags', reason: 'a set' }] }).unordered('GET /a')
    const compare = (a: unknown, b: unknown) => compareResponses(response(a), response(b), undefined, unordered)
    expect(compare({ tags: [1, 2, 3] }, { tags: [3, 1, 2] })).toEqual({ differences: [], ignored: [{ path: '$.tags', reason: 'your rule: a set' }] })
    expect(compare({ tags: [1, 2, 3] }, { tags: [3, 1, 4] }).differences).toEqual([changed('$.tags[1]', 2, 4)])
    expect(compare({ tags: [1, 2] }, { tags: [2] }).differences).toHaveLength(2)
    expect(compare({ tags: [1] }, { tags: [2, 1] }).differences).toEqual([{ path: '$.tags[1]', kind: 'added', candidate: 2 }])
    expect(compare({ other: [1, 2] }, { other: [2, 1] }).differences).toHaveLength(2)
  })
  it('refuses rules without a reason and settings it does not know', () => {
    expect(() => checkConfig({ ignore: [{ field: '$.a' }] })).toThrow('the rule for $.a in ignore needs a reason')
    expect(() => checkConfig({ ignored: [] })).toThrow('unknown setting: ignored')
    expect(() => checkConfig({ ignore: [{ field: '$.a', reason: 'x', path: '/a' }] })).toThrow('unknown setting in the rule')
    expect(() => checkConfig(undefined)).toThrow('must export an object')
    expect(checkConfig({ protect: ['points'] })).toEqual({ protect: ['points'] })
  })
})

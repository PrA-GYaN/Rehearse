import { encodeBody, type Exchange, type QueryEvent } from '@rehearse/protocol'
import { describe, expect, it } from 'vitest'
import { compareResponses, newTokens } from './compare.ts'
import { IdMap, type Reply } from './ids.ts'

const json = { 'content-type': 'application/json' }
interface Options { request?: unknown; response?: unknown; headers?: Record<string, string>; setCookie?: string[]; status?: number; queries?: Partial<QueryEvent>[] }
const exchange = (method: string, url: string, o: Options = {}): Exchange => ({
  request: { type: 'request', request: 1, at: 0, method, url, headers: { ...(o.request ? json : {}), ...o.headers } },
  response: {
    type: 'response', request: 1, status: o.status ?? 200, durationMs: 1, finished: true,
    headers: { ...json, ...(o.setCookie ? { 'set-cookie': o.setCookie } : {}) },
    requestBody: encodeBody(Buffer.from(o.request ? JSON.stringify(o.request) : '')), body: encodeBody(Buffer.from(JSON.stringify(o.response ?? null))),
  },
  queries: (o.queries ?? []) as QueryEvent[], outgoing: [], jobs: [],
})
const reply = (body: unknown, over: Partial<Reply> = {}): Reply => ({ status: 200, headers: json, body: Buffer.from(JSON.stringify(body)), ...over })
const sent = (ids: IdMap, e: Exchange) => {
  const { url, headers, body, swaps } = ids.swap(e)
  return { url, headers, body: body.length ? JSON.parse(body.toString()) : undefined, swaps }
}

const OLD = 'kX93hdA72hdjQpL0sYt5', NEW = 'Zz81mmQ07plaWnB4rRe2'
const UUID_A = '6a1f3c52-8f0e-4b7d-9a55-0c1d2e3f4a5b', UUID_B = 'b7c8d9e0-1a2b-4c3d-8e4f-5a6b7c8d9e0f'

describe('swapping', () => {
  it('swaps an ID in the path, query and body, but only where that kind of ID belongs', () => {
    const ids = new IdMap()
    ids.learn(exchange('POST', '/carts', { response: { id: 5 } }), reply({ id: 9 }))
    const r = sent(ids, exchange('POST', '/carts/5/items/5?cartId=5&page=5', { request: { cart_id: 5, cartIds: [5, 6], productId: 5, quantity: 5, note: '5' } }))
    expect(r.url).toBe('/carts/9/items/5?cartId=9&page=5')
    expect(r.body).toEqual({ cart_id: 9, cartIds: [9, 6], productId: 5, quantity: 5, note: '5' })
    expect(r.swaps.map(s => [s.where, s.field, s.kind, s.from, s.to])).toEqual([
      ['path', 'carts', 'cart', '5', '9'], ['query', 'cartId', 'cart', '5', '9'], ['body', 'cart_id', 'cart', '5', '9'], ['body', 'cartIds', 'cart', '5', '9'],
    ])
  })
  it('keeps IDs apart when two of them trade places', () => {
    const ids = new IdMap()
    ids.learn(exchange('POST', '/carts', { response: { id: 5 } }), reply({ id: 6 }))
    ids.learn(exchange('POST', '/carts', { response: { id: 6 } }), reply({ id: 5 }))
    expect(sent(ids, exchange('GET', '/carts/5')).url).toBe('/carts/6')
    expect(sent(ids, exchange('GET', '/carts/6')).url).toBe('/carts/5')
  })
  it('uses the query to see that a checkout returned an order', () => {
    const ids = new IdMap()
    ids.learn(exchange('POST', '/carts/1/checkout', { response: { id: 812 }, queries: [{ sql: 'insert into orders(x) values ($1) returning *', rows: [{ id: 812 }] }] }), reply({ id: 954 }))
    expect(sent(ids, exchange('GET', '/orders/812')).url).toBe('/orders/954')
    expect(sent(ids, exchange('GET', '/carts/812')).url).toBe('/carts/812')
  })
  it('swaps tokens in cookies and headers, as whole values only', () => {
    const ids = new IdMap()
    ids.learn(exchange('POST', '/login', { setCookie: [`sid=${OLD}; HttpOnly`] }), reply(null, { headers: { ...json, 'set-cookie': [`sid=${NEW}; HttpOnly`] } }))
    const { headers } = sent(ids, exchange('GET', '/me', { headers: { cookie: `theme=dark; sid=${OLD}`, authorization: `Bearer ${OLD}`, 'x-other': `${OLD}9` } }))
    expect(headers).toEqual({ cookie: `theme=dark; sid=${NEW}`, authorization: `Bearer ${NEW}`, 'x-other': `${OLD}9` })
  })
  it('swaps UUIDs inside text', () => {
    const ids = new IdMap()
    ids.learn(exchange('POST', '/orders', { response: { reference: UUID_A } }), reply({ reference: UUID_B }))
    expect(sent(ids, exchange('POST', '/notes', { request: { text: `About ${UUID_A}, thanks`, other: `x${UUID_A}` } })).body)
      .toEqual({ text: `About ${UUID_B}, thanks`, other: `x${UUID_A}` })
  })
  it('leaves a body without known IDs exactly as it was', () => {
    const e = exchange('POST', '/carts', { request: { a: 1 } })
    e.response.requestBody.data = '{ "a":1.0 }'
    expect(new IdMap().swap(e).body.toString()).toBe('{ "a":1.0 }')
  })
  it('learns nothing from a different status, or from lists that do not line up', () => {
    const ids = new IdMap()
    ids.learn(exchange('POST', '/carts', { response: { id: 5 } }), reply({ id: 9 }, { status: 500 }))
    ids.learn(exchange('GET', '/carts', { response: [{ id: 5 }] }), reply([{ id: 7 }, { id: 9 }]))
    expect(sent(ids, exchange('GET', '/carts/5')).url).toBe('/carts/5')
  })
})

describe('newTokens', () => {
  const recorded = (id: string) => exchange('POST', '/accounts', { response: { id } })
  const compare = (base: IdMap, candidate: IdMap, a: unknown, b: unknown) => {
    const response = (body: unknown) => exchange('GET', '/', { response: body }).response
    return compareResponses(response({ id: a }), response({ id: b }), newTokens(base, candidate)).differences.length
  }
  const learned = (...pairs: [string, string][]) => {
    const ids = new IdMap()
    for (const [from, to] of pairs) ids.learn(recorded(from), reply({ id: to }))
    return ids
  }
  it('accepts random values that both versions created for the same thing', () => {
    expect(compare(learned([OLD, NEW]), learned([OLD, 'aB3dE6gH9jK2mN5pQ8s']), NEW, 'aB3dE6gH9jK2mN5pQ8s')).toBe(0)
  })
  it('still reports the ID of something else', () => {
    const x = '11111111-1111-4111-8111-111111111111', y = '22222222-2222-4222-8222-222222222222'
    expect(compare(learned([UUID_A, x], [UUID_B, y]), learned([UUID_A, x], [UUID_B, y]), x, y)).toBe(1)
  })
  it('still reports a fixed value that changed', () => {
    expect(compare(learned([OLD, OLD]), learned([OLD, NEW]), OLD, NEW)).toBe(1)
  })
  it('still reports a token that is the same every time', () => {
    const candidate = learned([UUID_A, NEW.toLowerCase()], [OLD, NEW], ['pP11223344556677qq', NEW])
    expect(compare(learned(['pP11223344556677qq', 'rR99887766554433ss']), candidate, 'rR99887766554433ss', NEW)).toBe(1)
  })
})

it('reports a cookie that lost its HttpOnly setting', () => {
  const login = (cookie: string) => exchange('POST', '/login', { setCookie: [cookie] }).response
  expect(compareResponses(login('sid=1; Path=/; HttpOnly'), login('sid=1; Path=/')).differences)
    .toEqual([{ path: 'cookie.sid.httponly', kind: 'missing', base: true }])
})

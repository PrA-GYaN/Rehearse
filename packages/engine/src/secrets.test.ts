import { encodeBody, type Exchange } from '@rehearse/protocol'
import { expect, it } from 'vitest'
import { HIDDEN, Secrets } from './secrets.ts'

const json = { 'content-type': 'application/json' }
const exchange = {
  request: { url: '/login?api_key=key-in-the-url', headers: { ...json, cookie: 'sid=old-cookie-value; theme=dark-blue', authorization: 'Bearer header-token-1' } },
  response: { headers: { ...json, 'set-cookie': ['sid=new-cookie-value; Path=/'] }, requestBody: encodeBody(Buffer.from('{"email":"a@example.com","password":"hunter2-é\\"x"}')), body: encodeBody(Buffer.from('{"nested":{"accessToken":["listed-token"]}}')) },
  queries: [
    { sql: 'insert into sessions(token_hash, account_id) values ($1, $2)', params: ['hash-inserted', 'account-id-1'], rows: [] },
    { sql: 'select * from s where s.token_hash = $1 and name = $2', params: ['hash-selected', 'plain-name'], rows: [{ password_hash: 'hash-in-a-row' }] },
  ],
  outgoing: [],
} as unknown as Exchange

const secrets = new Secrets(['phone'])
secrets.learnExchange(exchange)

it('finds secrets in every part of a request, and hides them in any text', () => {
  for (const s of ['key-in-the-url', 'old-cookie-value', 'new-cookie-value', 'header-token-1', 'hunter2-é"x', 'listed-token', 'hash-inserted', 'hash-selected', 'hash-in-a-row']) {
    expect(secrets.text(`before ${s} after`)).toBe(`before ${HIDDEN} after`)
    expect(secrets.text(JSON.stringify({ a: s }))).toBe(`{"a":"${HIDDEN}"}`)
    expect(secrets.text(`?x=${encodeURIComponent(s)}&y=1`)).toBe(`?x=${HIDDEN}&y=1`)
  }
  for (const s of ['a@example.com', 'account-id-1', 'plain-name']) expect(secrets.text(s)).toBe(s)
})
it('hides values by the name of their field, also when never seen before', () => {
  expect(secrets.difference({ path: '$.user.password', kind: 'changed', base: 'a', candidate: 'b' })).toEqual({ path: '$.user.password', kind: 'changed', base: HIDDEN, candidate: HIDDEN })
  expect(secrets.difference({ path: '$.phone', kind: 'added', candidate: '555' }).candidate).toBe(HIDDEN)
  expect(secrets.difference({ path: 'cookie.sid.value', kind: 'missing', base: 'abc' }).base).toBe(HIDDEN)
  expect(secrets.difference({ path: 'accounts #1', kind: 'added', candidate: { name: 'A', password_hash: 'x', reset: { token: 1 } } }).candidate).toEqual({ name: 'A', password_hash: HIDDEN, reset: { token: HIDDEN } })
  expect(secrets.difference({ path: 'call POST http://x/token.body.amount', kind: 'changed', base: 1, candidate: 2 }).base).toBe(1)
})
it('keeps what is not secret, and shows that a secret became empty', () => {
  expect(secrets.difference({ path: 'cookie.sid.httponly', kind: 'missing', base: true }).base).toBe(true)
  expect(secrets.difference({ path: '$.token', kind: 'changed', base: 'x', candidate: null })).toMatchObject({ base: HIDDEN, candidate: null })
  expect(secrets.difference({ path: '$.total', kind: 'changed', base: 100, candidate: 200 })).toMatchObject({ base: 100, candidate: 200 })
})

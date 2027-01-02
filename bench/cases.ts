/**
 * The planted bugs and harmless refactors. They were written before the comparison was tuned.
 * Bugs marked `heldOut` are only run to measure, never to improve the tool, so it can't be fitted to them.
 */
import { decodeBody, type Exchange } from '../packages/protocol/src/index.ts'

export interface Case {
  name: string
  file: string
  heldOut?: true
  /** True when the recorded traffic uses the changed behaviour. Otherwise a missed bug would say nothing about the tool. */
  reached: (recording: Exchange[]) => boolean
  /** The right answer to "why did this change?". Written before Rehearse could look for causes. */
  cause?: ExpectedCause
  /** The right warning about a change that gives the same answers. Written before Rehearse could warn. */
  warns?: ExpectedWarning
}
export type ExpectedWarning =
  /** A query that one request now repeats. */
  | { kind: 'extra-queries'; route: string; shows: RegExp; file: string }
  /** Changed lines that no request reached. All of these must be named, as they are numbered in the new version. */
  | { kind: 'not-run'; file: string; lines: number[] }
export interface ExpectedCause {
  kind: 'different-data' | 'different-query' | 'missing-or-extra' | 'different-result'
  /** Must be in the query, call or job that is shown, or be `migration`. */
  shows: RegExp
  /** The file that must be shown, in the old or the new version. */
  file?: string
  /**
   * The line to send a developer to, in each version. Null when it is not there in that version, or has no part in it.
   * Written before Rehearse could look for lines. `line: null` means that it must not name any line.
   */
  line: { file: string; base: number | null; candidate: number | null } | null
}

const json = (text: string): any => { try { return JSON.parse(text) } catch { return null } }
const sent = (e: Exchange) => json(decodeBody(e.response.requestBody).toString())
const got = (e: Exchange) => json(decodeBody(e.response.body).toString())
const cookie = (e: Exchange) => String(e.request.headers.cookie ?? '')
const to = (method: string, url: RegExp, status = 200) => (e: Exchange) => e.request.method === method && url.test(e.request.url) && e.response.status === status
const orderId = (e: Exchange) => Number(e.request.url.split('/')[2])

const checkout = to('POST', /^\/carts\/\d+\/checkout$/, 201)
const order = to('GET', /^\/orders\/\d+$/)
const orders = to('GET', /^\/orders$/)
const cancel = to('POST', /^\/orders\/\d+\/cancel$/)
const summary = to('GET', /^\/account\/summary$/)
const page = to('GET', /^\/products\?.*page=/)

const PERCENT: Record<string, number> = { SAVE10: 10, SAVE15: 15 }
/** Checkouts where another way of rounding gives another total. The prices come from the recorded query. */
const otherTotal = (total: (lines: { price_cents: number; quantity: number }[], keep: number) => number) => (all: Exchange[]) =>
  all.filter(checkout).some(e => {
    const lines = (e.queries.find(q => q.sql.includes('from cart_items') && /^\s*select/.test(q.sql))?.rows ?? []) as { price_cents: number; quantity: number }[]
    return total(lines, 100 - (PERCENT[sent(e)?.discountCode] ?? 0)) !== got(e).total_cents
  })
const any = (test: (e: Exchange) => boolean) => (all: Exchange[]) => all.some(test)
/** An order that this visitor bought and did not cancel, seen before a request of theirs. */
const boughtBefore = (all: Exchange[], at: Exchange, test: (order: any) => boolean) => {
  const earlier = all.slice(0, all.indexOf(at)).filter(e => cookie(e) === cookie(at))
  const cancelled = new Set(earlier.filter(cancel).map(orderId))
  return earlier.some(e => order(e) && !cancelled.has(orderId(e)) && test(got(e)))
}

export const BUGS: Case[] = [
  { name: 'Total rounded once, not per item', file: '01-rounding', cause: { kind: 'different-result', shows: /insert into orders/, file: 'src/app.ts', line: { file: 'src/pricing.ts', base: 7, candidate: 7 } }, reached: otherTotal((lines, keep) => Math.round((lines.reduce((s, l) => s + l.price_cents * l.quantity, 0) * keep) / 100)) },
  { name: 'Discount rounded down', file: '02-round-down', heldOut: true, cause: { kind: 'different-result', shows: /insert into orders/, file: 'src/app.ts', line: { file: 'src/pricing.ts', base: 7, candidate: 7 } }, reached: otherTotal((lines, keep) => lines.reduce((s, l) => s + Math.floor((l.price_cents * keep) / 100) * l.quantity, 0)) },
  { name: 'Login cookie ends after 86 seconds', file: '03-short-login', cause: { kind: 'different-result', shows: /insert into sessions/, file: 'src/accounts.ts', line: { file: 'src/accounts.ts', base: 8, candidate: 8 } }, reached: any(to('POST', /^\/login$/)) },
  { name: 'Delivery date one month early', file: '04-month-off-by-one', heldOut: true, cause: { kind: 'different-result', shows: /from order_items/, file: 'src/orders.ts', line: { file: 'src/orders.ts', base: 11, candidate: 11 } }, reached: any(order) },
  { name: 'Phone number can no longer be removed', file: '05-phone-never-cleared', cause: { kind: 'different-query', shows: /update accounts/, file: 'src/accounts.ts', line: { file: 'src/accounts.ts', base: 73, candidate: 73 } }, reached: any(e => to('PATCH', /^\/me$/)(e) && sent(e).phone === null) },
  { name: 'Nothing spent is null, not 0', file: '06-null-total', heldOut: true, cause: { kind: 'different-query', shows: /as spent_cents/, file: 'src/orders.ts', line: { file: 'src/orders.ts', base: 53, candidate: 53 } }, reached: any(e => summary(e) && got(e).orders === 0) },
  { name: 'Anyone can read any order', file: '07-any-order-readable', cause: { kind: 'different-query', shows: /select \* from orders where id/, file: 'src/orders.ts', line: { file: 'src/orders.ts', base: 27, candidate: 27 } }, reached: any(to('GET', /^\/orders\/\d+$/, 404)) },
  {
    name: 'Anyone can cancel any order', file: '08-any-order-cancellable', cause: { kind: 'different-query', shows: /update orders set cancelled_at/, file: 'src/orders.ts', line: { file: 'src/orders.ts', base: 40, candidate: 40 } }, heldOut: true,
    reached: all => all.some((e, i) => to('POST', /^\/orders\/\d+\/cancel$/, 404)(e) && !all.slice(0, i).some(c => cancel(c) && orderId(c) === orderId(e))),
  },
  { name: 'Prices sorted as text', file: '09-price-sorted-as-text', cause: { kind: 'different-query', shows: /from products order by/, file: 'src/app.ts', line: { file: 'src/app.ts', base: 27, candidate: 27 } }, reached: any(e => page(e) && e.request.url.includes('sort=price')) },
  { name: 'Oldest orders first', file: '10-oldest-orders-first', heldOut: true, cause: { kind: 'different-query', shows: /from orders o left join refunds/, file: 'src/orders.ts', line: { file: 'src/orders.ts', base: 20, candidate: 20 } }, reached: any(e => orders(e) && got(e).length > 1) },
  { name: 'Paging skips the first items', file: '11-page-skips-items', cause: { kind: 'different-query', shows: /from products order by/, file: 'src/app.ts', line: { file: 'src/app.ts', base: 28, candidate: 28 } }, reached: any(page) },
  { name: 'A page after the last one', file: '12-page-after-the-last', heldOut: true, cause: { kind: 'different-result', shows: /as total from products/, file: 'src/app.ts', line: { file: 'src/app.ts', base: 30, candidate: 30 } }, reached: any(e => page(e) && !got(e).has_more && got(e).items.length > 0) },
  { name: 'Spending counted once per item', file: '13-total-counted-per-item', cause: { kind: 'different-query', shows: /as spent_cents/, file: 'src/orders.ts', line: { file: 'src/orders.ts', base: 54, candidate: 54 } }, reached: all => all.some(e => summary(e) && boughtBefore(all, e, o => o.items.length > 1)) },
  { name: 'Only refunded orders are listed', file: '14-only-refunded-orders', heldOut: true, cause: { kind: 'different-query', shows: /join refunds/, file: 'src/orders.ts', line: { file: 'src/orders.ts', base: 19, candidate: 19 } }, reached: any(e => orders(e) && got(e).some((o: any) => o.refunded_cents === null)) },
  { name: 'Cart not emptied after checkout', file: '15-cart-not-emptied', cause: { kind: 'missing-or-extra', shows: /delete from cart_items/, file: 'src/app.ts', line: { file: 'src/app.ts', base: 83, candidate: null } }, reached: any(checkout) },
  { name: 'Session still valid after logout', file: '16-session-not-ended', heldOut: true, cause: { kind: 'missing-or-extra', shows: /delete from sessions/, file: 'src/accounts.ts', line: { file: 'src/accounts.ts', base: 57, candidate: null } }, reached: any(e => to('POST', /^\/logout$/, 204)(e) && cookie(e) !== '') },
  { name: 'Customer charged twice', file: '17-charged-twice', cause: { kind: 'missing-or-extra', shows: /\/charges/, file: 'src/services.ts', line: { file: 'src/services.ts', base: null, candidate: 11 } }, reached: any(e => checkout(e) && e.outgoing.some(c => c.url.endsWith('/charges'))) },
  { name: 'Receipt sent twice', file: '18-two-receipts', cause: { kind: 'missing-or-extra', shows: /job receipt/, file: 'src/jobs.ts', line: { file: 'src/app.ts', base: null, candidate: 88 } }, reached: any(e => e.jobs.some(j => j.name === 'receipt')) },
  { name: 'Migration rounds all prices', file: '19-migration-rounds-prices', cause: { kind: 'different-data', shows: /migration/, line: null }, reached: any(e => to('GET', /^\/products$/)(e) && got(e).some((p: any) => p.price_cents % 5 !== 0)) },
  { name: 'Migration drops the time of orders', file: '20-migration-drops-the-time', cause: { kind: 'different-data', shows: /migration/, line: null }, reached: any(checkout) },
]

export const REFACTORS: Case[] = [
  { name: 'Queries rewritten with other aliases', file: '01-query-aliases', reached: all => all.some(to('GET', /^\/products\/\d+$/)) && all.some(to('GET', /^\/carts\/\d+$/)) },
  { name: 'A loop instead of reduce', file: '02-loop-instead-of-reduce', reached: any(checkout) },
  { name: 'Session looked up in two queries', file: '03-session-in-two-queries', reached: any(to('GET', /^\/me$/)) },
  { name: 'Two queries at the same time', file: '04-queries-at-the-same-time', reached: any(page) },
  { name: 'New index and a subquery', file: '05-new-index', reached: any(summary) },
]

/** The answers stay the same, so these are not bugs, but the user should be told. */
export const WARNINGS: Case[] = [
  {
    name: 'One query for every item in a cart', file: '01-query-per-cart-line', reached: any(e => to('GET', /^\/carts\/\d+$/)(e) && got(e).items.length >= 3),
    warns: { kind: 'extra-queries', route: 'GET /carts/*', shows: /select name, price_cents from products/, file: 'src/app.ts' },
  },
  {
    name: 'One query for every item in an order', file: '02-query-per-order-line', heldOut: true, reached: any(e => order(e) && got(e).items.length >= 3),
    warns: { kind: 'extra-queries', route: 'GET /orders/*', shows: /select name from products/, file: 'src/orders.ts' },
  },
  // Here the traffic must not reach the change.
  {
    name: 'Changed error path that never ran', file: '03-error-path-not-run', reached: all => !all.some(e => /\/checkout$/.test(e.request.url) && e.response.status >= 500),
    warns: { kind: 'not-run', file: 'src/app.ts', lines: [90] },
  },
  {
    name: 'New route that nobody used', file: '04-new-route-not-run', heldOut: true, reached: all => !all.some(e => e.request.url.endsWith('/label')),
    warns: { kind: 'not-run', file: 'src/orders.ts', lines: [15, 54, 55, 56] },
  },
]

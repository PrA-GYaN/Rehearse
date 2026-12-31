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
  { name: 'Total rounded once, not per item', file: '01-rounding', reached: otherTotal((lines, keep) => Math.round((lines.reduce((s, l) => s + l.price_cents * l.quantity, 0) * keep) / 100)) },
  { name: 'Discount rounded down', file: '02-round-down', heldOut: true, reached: otherTotal((lines, keep) => lines.reduce((s, l) => s + Math.floor((l.price_cents * keep) / 100) * l.quantity, 0)) },
  { name: 'Login cookie ends after 86 seconds', file: '03-short-login', reached: any(to('POST', /^\/login$/)) },
  { name: 'Delivery date one month early', file: '04-month-off-by-one', heldOut: true, reached: any(order) },
  { name: 'Phone number can no longer be removed', file: '05-phone-never-cleared', reached: any(e => to('PATCH', /^\/me$/)(e) && sent(e).phone === null) },
  { name: 'Nothing spent is null, not 0', file: '06-null-total', heldOut: true, reached: any(e => summary(e) && got(e).orders === 0) },
  { name: 'Anyone can read any order', file: '07-any-order-readable', reached: any(to('GET', /^\/orders\/\d+$/, 404)) },
  {
    name: 'Anyone can cancel any order', file: '08-any-order-cancellable', heldOut: true,
    reached: all => all.some((e, i) => to('POST', /^\/orders\/\d+\/cancel$/, 404)(e) && !all.slice(0, i).some(c => cancel(c) && orderId(c) === orderId(e))),
  },
  { name: 'Prices sorted as text', file: '09-price-sorted-as-text', reached: any(e => page(e) && e.request.url.includes('sort=price')) },
  { name: 'Oldest orders first', file: '10-oldest-orders-first', heldOut: true, reached: any(e => orders(e) && got(e).length > 1) },
  { name: 'Paging skips the first items', file: '11-page-skips-items', reached: any(page) },
  { name: 'A page after the last one', file: '12-page-after-the-last', heldOut: true, reached: any(e => page(e) && !got(e).has_more && got(e).items.length > 0) },
  { name: 'Spending counted once per item', file: '13-total-counted-per-item', reached: all => all.some(e => summary(e) && boughtBefore(all, e, o => o.items.length > 1)) },
  { name: 'Only refunded orders are listed', file: '14-only-refunded-orders', heldOut: true, reached: any(e => orders(e) && got(e).some((o: any) => o.refunded_cents === null)) },
  { name: 'Cart not emptied after checkout', file: '15-cart-not-emptied', reached: any(checkout) },
  { name: 'Session still valid after logout', file: '16-session-not-ended', heldOut: true, reached: any(e => to('POST', /^\/logout$/, 204)(e) && cookie(e) !== '') },
  { name: 'Customer charged twice', file: '17-charged-twice', reached: any(e => checkout(e) && e.outgoing.some(c => c.url.endsWith('/charges'))) },
  { name: 'Receipt sent twice', file: '18-two-receipts', reached: any(e => e.jobs.some(j => j.name === 'receipt')) },
  { name: 'Migration rounds all prices', file: '19-migration-rounds-prices', reached: any(e => to('GET', /^\/products$/)(e) && got(e).some((p: any) => p.price_cents % 5 !== 0)) },
  { name: 'Migration drops the time of orders', file: '20-migration-drops-the-time', reached: any(checkout) },
]

export const REFACTORS: Case[] = [
  { name: 'Queries rewritten with other aliases', file: '01-query-aliases', reached: all => all.some(to('GET', /^\/products\/\d+$/)) && all.some(to('GET', /^\/carts\/\d+$/)) },
  { name: 'A loop instead of reduce', file: '02-loop-instead-of-reduce', reached: any(checkout) },
  { name: 'Session looked up in two queries', file: '03-session-in-two-queries', reached: any(to('GET', /^\/me$/)) },
  { name: 'Two queries at the same time', file: '04-queries-at-the-same-time', reached: any(page) },
  { name: 'New index and a subquery', file: '05-new-index', reached: any(summary) },
]

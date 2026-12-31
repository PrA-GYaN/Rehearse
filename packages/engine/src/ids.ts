/**
 * Matches IDs and tokens. A recorded request can contain an ID that is different in the replay, such as
 * a session token. Pairs are learned from responses, then swapped into later requests.
 */
import { decodeBody, type Exchange, type OutgoingEvent } from '@rehearse/protocol'

export interface Swap { where: 'path' | 'query' | 'header' | 'cookie' | 'body'; field: string; kind: string; from: string; to: string }
export interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }
export interface Outgoing { url: string; headers: Record<string, string | string[]>; body: Buffer; swaps: Swap[] }

/** UUIDs and long random tokens. They are unique, so they can be matched anywhere. */
const OPAQUE = 'token'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** UUIDs are easy to recognise, so they are also matched inside text, such as an email subject. */
const UUIDS_IN_TEXT = /(?<![\w-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-])/gi
const isToken = (s: string) =>
  s.length >= 16 && /^[\w\-+/=.~%]+$/.test(s) && /[a-z]/i.test(s) && (/\d/.test(s) || (s.length >= 20 && /[a-z]/.test(s) && /[A-Z]/.test(s)))
export const isOpaque = (s: unknown): s is string => typeof s === 'string' && (UUID.test(s) || isToken(s))
const isNumeric = (v: unknown): v is string | number => (typeof v === 'number' ? Number.isSafeInteger(v) && v >= 0 : typeof v === 'string' && /^\d{1,19}$/.test(v))

const singular = (word: string) =>
  word.toLowerCase().replace(/[_-]/g, '').replace(/ies$/, 'y').replace(/(ss|x|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1')
/** `cart_id`, `cartId` and `cartIds` hold cart IDs. `id` alone depends on where it is, and other names hold none. */
const kindOfField = (key: string) => {
  const match = /^(.+?)(?:[_-]ids?|Ids?|IDs?)$/.exec(key)
  return match?.[1] ? singular(match[1]) : null
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const decode = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }
const isJson = (headers: Reply['headers']) => String(headers['content-type'] ?? '').includes('json')
const parseJson = (body: Buffer): unknown => { try { return JSON.parse(body.toString('utf8')) } catch { return undefined } }
const list = (v: string | string[] | undefined) => (v === undefined ? [] : Array.isArray(v) ? v : [v])

/** What an `id` in this URL's body refers to: `/orders` and `/orders/5` hold orders. */
const kindOfUrl = (url: string) => {
  const last = (url.split('?')[0] as string).split('/').filter(s => s && !isNumeric(s) && !isOpaque(decode(s))).at(-1)
  return last ? singular(last) : null
}

/** The address without its IDs, so calls can be matched when an ID is different. */
export const urlPattern = (url: string) =>
  url.split(/([/?&=])/).map((part, i) => (i > 4 && (isNumeric(part) || isOpaque(decode(part))) ? '*' : part)).join('')

/** Tables whose rows had this ID. `POST /carts/5/checkout` returns an order, which only its query shows. */
function kindsOfRows({ queries }: Pick<Exchange, 'queries'>, id: string): string[] {
  return queries.flatMap(q => {
    const table = /^\s*(?:insert\s+into|update)\s+(?:"?\w+"?\.)?"?(\w+)/i.exec(q.sql)?.[1]
    return table && q.rows.some(r => isObject(r) && String(r.id) === id) ? [singular(table)] : []
  })
}

export function parseCookies(headers: Reply['headers']): { name: string; value: string; attributes: Record<string, string | true> }[] {
  return list(headers['set-cookie']).map(line => {
    const [pair = '', ...rest] = line.split(';').map(s => s.trim())
    const attributes = Object.fromEntries(rest.filter(Boolean).map(a => {
      const at = a.indexOf('=')
      return at === -1 ? [a.toLowerCase(), true as const] : [a.slice(0, at).toLowerCase(), a.slice(at + 1)]
    }))
    const at = pair.indexOf('=')
    return { name: pair.slice(0, at), value: pair.slice(at + 1), attributes }
  })
}

/** The IDs one side created during the replay, linked to the recorded ones. */
export class IdMap {
  readonly #replayed = new Map<string, Map<string, string>>()
  readonly #recorded = new Map<string, Map<string, string>>()
  /** IDs that `swap` recognised. Only filled for `usedBy`. */
  #found: string[] | null = null

  /** The IDs and tokens in a recorded response, as `kind value`. */
  static createdBy(recorded: Exchange): string[] {
    const ids = new IdMap()
    ids.learn(recorded, { status: recorded.response.status, headers: recorded.response.headers, body: decodeBody(recorded.response.body) })
    return [...ids.#replayed].flatMap(([kind, values]) => [...values.keys()].map(v => `${kind} ${v}`))
  }

  /** Which of these IDs a recorded request sends. */
  static usedBy(recorded: Exchange, among: ReadonlyMap<string, unknown>): string[] {
    if (!among.size) return []
    const ids = new IdMap()
    for (const id of among.keys()) { const at = id.indexOf(' '); ids.#add(id.slice(0, at), id.slice(at + 1), id.slice(at + 1)) }
    ids.#found = []
    ids.swap(recorded)
    return ids.#found
  }

  /** A recorded ID always means the same thing, so the first pair wins. Two IDs never share one replayed ID. */
  #add(kind: string, recorded: string, replayed: string) {
    const to = this.#replayed.get(kind) ?? new Map<string, string>()
    const from = this.#recorded.get(kind) ?? new Map<string, string>()
    if (to.has(recorded) || from.has(replayed)) return
    this.#replayed.set(kind, to.set(recorded, replayed))
    this.#recorded.set(kind, from.set(replayed, recorded))
  }

  #opaque(recorded: string, replayed: string) {
    if (isOpaque(recorded) && isOpaque(replayed) && UUID.test(recorded) === UUID.test(replayed)) this.#add(OPAQUE, recorded, replayed)
  }

  learn(recorded: Exchange, reply: Reply) {
    if (recorded.response.status !== reply.status) return // a different outcome says nothing about IDs
    const cookies = new Map(parseCookies(reply.headers).map(c => [c.name, c.value]))
    for (const { name, value } of parseCookies(recorded.response.headers)) this.#opaque(value, cookies.get(name) ?? '')
    const [from, to] = [recorded.response.headers.location, reply.headers.location]
    if (typeof from === 'string' && typeof to === 'string') this.#learnUrl(from, to)
    if (!isJson(recorded.response.headers) || !isJson(reply.headers)) return
    this.#learnValue(parseJson(decodeBody(recorded.response.body)), parseJson(reply.body), '', kindOfUrl(recorded.request.url), recorded)
  }

  /** Values the app created and sent out, such as an order reference, before any response shows them. */
  learnCall(recorded: OutgoingEvent, url: string, body: Buffer) {
    this.#learnUrl(recorded.url, url)
    if (isJson(recorded.headers)) this.#learnValue(parseJson(decodeBody(recorded.body)), parseJson(body), '', kindOfUrl(recorded.url), { queries: [] })
  }

  /** What a recorded call looks like on this side. */
  swapCall(call: OutgoingEvent): { url: string; body: Buffer } {
    return { url: this.#swapUrl(call.url, []), body: this.swapBody(call.headers, decodeBody(call.body), call.url) }
  }

  #learnUrl(from: string, to: string) {
    const [a, b] = [from, to].map(u => u.split(/[/?&=]/).map(decode)) as [string[], string[]]
    if (a.length !== b.length) return
    a.forEach((v, i) => {
      const other = b[i] as string
      if (isNumeric(v) && isNumeric(other) && i) this.#add(singular(a[i - 1] as string), v, other)
      else this.#opaque(v, other)
    })
  }

  #learnValue(a: unknown, b: unknown, key: string, parent: string | null, exchange: Pick<Exchange, 'queries'>) {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length === b.length) for (let i = 0; i < a.length; i++) this.#learnValue(a[i], b[i], key, parent, exchange) // otherwise the items don't line up
    } else if (isObject(a) && isObject(b)) {
      const inside = key ? singular(key) : parent
      for (const k of Object.keys(a)) if (Object.hasOwn(b, k)) this.#learnValue(a[k], b[k], k, inside, exchange)
    } else if (isNumeric(a) && isNumeric(b)) {
      const [from, to] = [String(a), String(b)]
      const kinds = key === 'id' ? [parent, ...kindsOfRows(exchange, from)] : [kindOfField(key)]
      for (const kind of new Set(kinds)) if (kind) this.#add(kind, from, to)
    } else if (typeof a === 'string' && typeof b === 'string') {
      if (/^(https?:\/)?\/\S*$/.test(a)) this.#learnUrl(a, b)
      else this.#opaque(a, b)
    }
  }

  /** The request to send: the recorded one, with every known ID replaced by this side's own. */
  swap({ request, response }: Exchange): Outgoing {
    const swaps: Swap[] = []
    const url = this.#swapUrl(request.url, swaps)
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name,
      name === 'cookie' ? this.#swapCookies(String(value), swaps)
      : Array.isArray(value) ? value.map(v => this.#swapWords(v, name, swaps)) : this.#swapWords(value, name, swaps)]))
    return { url, headers, body: this.swapBody(request.headers, decodeBody(response.requestBody), request.url, swaps), swaps }
  }

  swapBody(headers: Reply['headers'], body: Buffer, url: string, swaps: Swap[] = []): Buffer {
    if (isJson(headers)) {
      const before = swaps.length
      const value = this.#swapValue(parseJson(body), '', kindOfUrl(url), swaps)
      return swaps.length > before ? Buffer.from(JSON.stringify(value)) : body // untouched bodies stay byte for byte the same
    }
    if (!String(headers['content-type'] ?? '').includes('x-www-form-urlencoded')) return body
    return Buffer.from(this.#swapParams(body.toString('utf8'), 'body', swaps))
  }

  #find(kind: string | null, value: string, where: Swap['where'], field: string, swaps: Swap[]): string {
    const used = isNumeric(value) ? kind : OPAQUE
    const to = (used ? this.#replayed.get(used)?.get(value) : undefined) ?? (where === 'body' ? this.#swapText(value) : undefined)
    if (used && to !== undefined) this.#found?.push(`${used} ${value}`)
    if (used && to !== undefined && to !== value) swaps.push({ where, field, kind: used, from: value, to })
    return to ?? value
  }

  #swapText = (text: string) => text.replace(UUIDS_IN_TEXT, id => this.#replayed.get(OPAQUE)?.get(id) ?? id)

  /** The text as it was recorded, with this side's new UUIDs translated back. */
  recordedText = (text: string) => text.replace(UUIDS_IN_TEXT, id => this.recordedToken(id) ?? id)

  #swapUrl(url: string, swaps: Swap[]): string {
    const at = url.indexOf('?')
    const parts = (at === -1 ? url : url.slice(0, at)).split('/')
    const path = parts.map((part, i) => {
      const value = decode(part)
      const to = this.#find(i ? singular(parts[i - 1] as string) : null, value, 'path', parts[i - 1] ?? '', swaps)
      return to === value ? part : encodeURIComponent(to)
    }).join('/')
    return at === -1 ? path : `${path}?${this.#swapParams(url.slice(at + 1), 'query', swaps)}`
  }

  #swapParams(text: string, where: 'query' | 'body', swaps: Swap[]): string {
    return text.split('&').map(pair => {
      const at = pair.indexOf('=')
      if (at === -1) return pair
      const [name, value] = [decode(pair.slice(0, at)), decode(pair.slice(at + 1))]
      const to = this.#find(kindOfField(name), value, where, name, swaps)
      return to === value ? pair : `${pair.slice(0, at)}=${encodeURIComponent(to)}`
    }).join('&')
  }

  #swapCookies(header: string, swaps: Swap[]): string {
    return header.split(/;\s*/).map(pair => {
      const at = pair.indexOf('=')
      return at === -1 ? pair : `${pair.slice(0, at)}=${this.#find(null, pair.slice(at + 1), 'cookie', pair.slice(0, at), swaps)}`
    }).join('; ')
  }

  /** Whole words only, so `Bearer <token>` works and part of a longer value is never touched. */
  #swapWords(value: string, field: string, swaps: Swap[]): string {
    return value.split(' ').map(word => this.#find(null, word, 'header', field, swaps)).join(' ')
  }

  #swapValue(value: unknown, key: string, parent: string | null, swaps: Swap[]): unknown {
    if (Array.isArray(value)) return value.map(v => this.#swapValue(v, key, parent, swaps))
    if (isObject(value)) {
      const inside = key ? singular(key) : parent
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.#swapValue(v, k, inside, swaps)]))
    }
    if (typeof value !== 'string' && !isNumeric(value)) return value
    const to = this.#find(key === 'id' ? parent : kindOfField(key), String(value), 'body', key, swaps)
    return typeof value === 'number' ? Number(to) : to
  }

  /** The recorded token this replayed one stands for, also if it stayed the same. */
  recordedToken(replayed: string): string | undefined {
    return this.#recorded.get(OPAQUE)?.get(replayed)
  }

  /** The recorded token this replayed one stands for, if the replay created a new one. */
  replacedToken(replayed: string): string | undefined {
    const recorded = this.recordedToken(replayed)
    return recorded === replayed ? undefined : recorded
  }

  /** True when a recorded value became this one in the replay, in a field that can hold an ID. */
  isPair(recorded: unknown, replayed: unknown, field: string): boolean {
    if (isNumeric(recorded) && isNumeric(replayed)) {
      const kind = kindOfField(field)
      if (field !== 'id' && !kind) return false
      const maps = kind ? [this.#replayed.get(kind)] : [...this.#replayed.values()]
      return maps.some(m => m?.get(String(recorded)) === String(replayed))
    }
    if (typeof recorded !== 'string' || typeof replayed !== 'string') return false
    return this.#replayed.get(OPAQUE)?.get(recorded) === replayed || this.#swapText(recorded) === replayed || (recorded.includes('/') && this.#swapUrl(recorded, []) === replayed)
  }
}

/** Keeps passwords, tokens and cookies out of everything that is shown or saved. */
import { decodeBody, type Exchange } from '@rehearse/protocol'
import type { Difference } from './compare.ts'

export const HIDDEN = '(hidden)'
const SECRET = /pass(?:word|wd|phrase|code)|secret|token|authorization|cookie|api[_-]?key|private[_-]?key|credential|session[_-]?id|card[_-]?number|^cv[cv]$/i
/** Shorter values are hidden in their own field only. Searching for them in other text would hide ordinary words. */
const MIN_LENGTH = 6

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export class Secrets {
  readonly #names: Set<string>
  /** Known values by their first characters, so a text is searched once, however many secrets there are. */
  readonly #values = new Map<string, Set<string>>()
  constructor(names: string[] = []) { this.#names = new Set(names.map(n => n.toLowerCase())) }

  isSecret = (name: string) => SECRET.test(name) || this.#names.has(name.toLowerCase())

  add(value: unknown) {
    if (typeof value === 'number') value = String(value)
    if (typeof value !== 'string' || value.length < MIN_LENGTH) return
    for (const v of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
      const start = v.slice(0, MIN_LENGTH)
      this.#values.set(start, (this.#values.get(start) ?? new Set()).add(v))
    }
  }

  /** Remembers every value in a field with a secret name, also inside lists and objects. */
  learn(value: unknown, secret = false) {
    if (Array.isArray(value)) for (const v of value) this.learn(v, secret)
    else if (isObject(value)) for (const [k, v] of Object.entries(value)) this.learn(v, secret || this.isSecret(k))
    else if (secret) this.add(value)
  }

  learnExchange({ request, response, queries, outgoing }: Exchange) {
    const body = (headers: Exchange['request']['headers'], b: Exchange['response']['body']) => {
      const type = String(headers['content-type'] ?? '')
      const text = decodeBody(b).toString('utf8')
      if (type.includes('x-www-form-urlencoded')) this.learn(Object.fromEntries(new URLSearchParams(text)))
      else if (type.includes('json')) try { this.learn(JSON.parse(text)) } catch {}
    }
    const headers = (all: Exchange['request']['headers']) => {
      for (const [name, value] of Object.entries(all)) {
        for (const v of [value].flat()) {
          if (name === 'cookie') for (const pair of v.split(/;\s*/)) this.add(pair.slice(pair.indexOf('=') + 1))
          else if (name === 'set-cookie') this.add(v.slice(v.indexOf('=') + 1).split(';')[0])
          else if (this.isSecret(name)) for (const word of [v, ...v.split(' ')]) this.add(word)
        }
      }
    }
    const query = (url: string) => { const at = url.indexOf('?'); if (at !== -1) this.learn(Object.fromEntries(new URLSearchParams(url.slice(at + 1)))) }
    headers(request.headers); headers(response.headers); query(request.url)
    body(request.headers, response.requestBody); body(response.headers, response.body)
    for (const q of queries) {
      this.learn(q.rows)
      for (const i of this.params(q.sql)) this.add(q.params[i])
    }
    for (const c of outgoing) { headers(c.headers); headers(c.responseHeaders); query(c.url); body(c.headers, c.body); body(c.responseHeaders, c.responseBody) }
  }

  /** Positions of the parameters that go into, or are compared with, a secret column. */
  params(sql: string): Set<number> {
    const out = new Set<number>()
    const columns = /insert\s+into\s+[\w."]+\s*\(([^)]*)\)\s*values\s*\(([^)]*)\)/i.exec(sql)
    if (columns) {
      const values = (columns[2] as string).split(',')
      ;(columns[1] as string).split(',').forEach((name, i) => {
        const at = /^\s*\$(\d+)/.exec(values[i] ?? '')
        if (at && this.isSecret(name.replace(/["\s]/g, ''))) out.add(Number(at[1]) - 1)
      })
    }
    for (const [, name, at] of sql.matchAll(/(\w+)"?\s*=\s*\$(\d+)/g)) if (this.isSecret(name as string)) out.add(Number(at) - 1)
    return out
  }

  text(text: string): string {
    let out = '', from = 0
    for (let i = 0; i + MIN_LENGTH <= text.length; ) {
      let longest = 0
      for (const v of this.#values.get(text.slice(i, i + MIN_LENGTH)) ?? []) if (v.length > longest && text.startsWith(v, i)) longest = v.length
      if (!longest) { i++; continue }
      out += text.slice(from, i) + HIDDEN
      from = i += longest
    }
    return out + text.slice(from)
  }

  value(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value)
    if (typeof value === 'number') return this.text(String(value)) === String(value) ? value : HIDDEN
    if (Array.isArray(value)) return value.map(v => this.value(v))
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.text(k), this.isSecret(k) && v !== null ? HIDDEN : this.value(v)]))
    return value
  }

  difference(d: Difference): Difference {
    // Settings of a cookie, such as HttpOnly, are not secret. Its value is.
    const names = d.path.startsWith('cookie.') ? [d.path.endsWith('.value') ? 'cookie' : ''] : d.path.replace(/^call \S+ \S+?(?=\.(?:url|body|content-type|idempotency-key)\b|$)/, '').split(/[.[\]"\s]+/)
    const secret = names.some(n => n && this.isSecret(n)) && !/^\S+ #\S*$/.test(d.path)
    const show = (v: unknown) => (secret && v !== null && v !== undefined ? HIDDEN : this.value(v))
    return {
      path: this.text(d.path), kind: d.kind,
      ...('base' in d ? { base: show(d.base) } : {}), ...('candidate' in d ? { candidate: show(d.candidate) } : {}),
    }
  }
}

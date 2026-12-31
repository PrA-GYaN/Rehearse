/** Decides which differences mean nothing. Every one that is ignored keeps its reason, so the report can show it. */
import type { Comparison, Difference, Ignored } from './compare.ts'
import { urlPattern } from './ids.ts'

export interface Rule {
  /** Such as `GET /orders/*`, or `database`. Without it, the rule applies everywhere. */
  route?: string
  /** Such as `$.items[].id`, or `orders.created_at` in the database. */
  field: string
  reason: string
}
/** The default export of `rehearse.config.ts`. */
export interface Config {
  /** Fields whose value may change. They must still exist, with the same type. */
  ignore?: Rule[]
  /** Lists in a response whose order means nothing. */
  unordered?: Rule[]
  /** Names of fields that are never ignored automatically, besides money, quantities and statuses. */
  protect?: string[]
  /** Names of fields whose values are never shown, besides passwords, tokens and cookies. */
  secrets?: string[]
}

export function checkConfig(value: unknown): Config {
  const fail = (problem: string): never => { throw new Error(`rehearse.config.ts: ${problem}`) }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail('it must export an object as default')
  for (const [key, list] of Object.entries(value)) {
    if (!['ignore', 'unordered', 'protect', 'secrets'].includes(key)) fail(`unknown setting: ${key}`)
    if (!Array.isArray(list)) return fail(`${key} must be a list`)
    for (const item of list) {
      if (key === 'protect' || key === 'secrets') {
        if (typeof item !== 'string' || !item) fail(`${key} must contain field names`)
        continue
      }
      if (typeof item?.field !== 'string' || !item.field) fail(`each rule in ${key} needs a field`)
      if (typeof item.reason !== 'string' || !item.reason.trim()) fail(`the rule for ${item.field} in ${key} needs a reason`)
      if (item.route !== undefined && typeof item.route !== 'string') fail(`the route for ${item.field} must be text`)
      for (const name of Object.keys(item)) if (!['route', 'field', 'reason'].includes(name)) fail(`unknown setting in the rule for ${item.field}: ${name}`)
    }
  }
  return value as Config
}

export const DATABASE = 'database'
/** `GET /carts/5?x=1` becomes `GET /carts/*`. */
export const routeOf = (method: string, url: string) => `${method} ${urlPattern(`http://app${url.split('?')[0]}`).slice('http://app'.length)}`

/** The field without list positions and IDs: `orders #5.total` becomes `orders.total`. */
export function fieldOf(path: string): string {
  const call = /^call (\S+) (\S+?)(\.(?:url|body|content-type|idempotency-key)\b.*)?$/.exec(path)
  if (call) return `call ${call[1]} ${urlPattern(call[2] as string)}${(call[3] ?? '').replace(/\[\d+\]/g, '[]')}`
  return path.replace(/^(\S+) #.*\.([\w-]+)$/, '$1.$2').replace(/\[\d+\]/g, '[]')
}

/** Money, quantities and statuses. Hiding a change in these could hide exactly the bug that matters. */
const PROTECTED = /price|amount|total|cents|cost|balance|spent|paid|discount|tax|fee|refund|charge|quantity|qty|count|stock|status|state$/i
export const isProtected = (field: string, more: string[] = []) => {
  const name = /([\w-]+)(?:\[\])*$/.exec(field)?.[1] ?? field
  return PROTECTED.test(name) || more.includes(name)
}

const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v)
/** Only the value is different. A field that disappeared, or became null, is never noise. */
const onlyValue = (d: Difference) => d.kind === 'changed' && typeOf(d.base) === typeOf(d.candidate)

const key = (route: string, path: string) => `${route}\n${fieldOf(path)}`

export class Rules {
  readonly #config: Config
  readonly #noise = new Set<string>()
  constructor(config: Config = {}) { this.#config = config }

  /** What differs between two runs of the same code is noise. Returns the differences that can't be ignored. */
  learnNoise(route: string, differences: Difference[]): Difference[] {
    return differences.filter(d => {
      if (!onlyValue(d) || isProtected(fieldOf(d.path), this.#config.protect)) return true
      this.#noise.add(key(route, d.path))
      return false
    })
  }

  #reason(route: string, d: Difference): string | null {
    if (!onlyValue(d)) return null
    const rule = this.#config.ignore?.find(r => (!r.route || r.route === route) && r.field === fieldOf(d.path))
    if (rule) return `your rule: ${rule.reason}`
    return this.#noise.has(key(route, d.path)) ? 'also changes when the old version is replayed twice' : null
  }

  /** Moves what the rules cover from the differences to the ignored list. */
  apply<T extends Comparison>(route: string, comparison: T): T {
    const ignored: Ignored[] = [...comparison.ignored]
    const differences = comparison.differences.filter(d => {
      const reason = this.#reason(route, d)
      if (reason) ignored.push({ path: d.path, reason })
      return !reason
    })
    return { ...comparison, differences, ignored }
  }

  /** The reason why the order of this list means nothing, or null. */
  unordered = (route: string) => (path: string): string | null => {
    const rule = this.#config.unordered?.find(r => (!r.route || r.route === route) && r.field === fieldOf(path))
    return rule ? `your rule: ${rule.reason}` : null
  }
}

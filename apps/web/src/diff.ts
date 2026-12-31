/** Puts two JSON values side by side, one row per line, and marks the lines that Rehearse reported as different. */
export type State = 'same' | 'changed' | 'missing' | 'added'
export interface Row { depth: number; base: string | null; candidate: string | null; state: State }

type Difference = { path: string; kind: 'changed' | 'missing' | 'added' }
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isList = (v: unknown) => Array.isArray(v) || isObject(v)
const pathOf = (path: string, key: string) => path + (/^[\w-]+$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`)

function linesOf(value: unknown, depth: number, label: string): { depth: number; text: string }[] {
  if (!isList(value) || !Object.keys(value as object).length) return [{ depth, text: label + JSON.stringify(value) }]
  const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}']
  return [
    { depth, text: label + open },
    ...(Array.isArray(value) ? value.flatMap(v => linesOf(v, depth + 1, '')) : Object.entries(value as object).flatMap(([k, v]) => linesOf(v, depth + 1, `${k}: `))),
    { depth, text: close },
  ]
}

export function diffRows(base: unknown, candidate: unknown, differences: Difference[]): Row[] {
  const states = new Map(differences.map(d => [d.path, d.kind]))
  const rows: Row[] = []
  const one = (value: unknown, side: 'base' | 'candidate', depth: number, label: string, state: State) => {
    for (const l of linesOf(value, depth, label)) rows.push({ depth: l.depth, base: null, candidate: null, state, [side]: l.text })
  }
  const walk = (a: unknown, b: unknown, path: string, depth: number, label: string) => {
    if ((Array.isArray(a) && Array.isArray(b)) || (isObject(a) && isObject(b))) {
      const list = Array.isArray(a)
      const [open, close] = list ? ['[', ']'] : ['{', '}']
      const [x, y] = [a, b] as [Record<string, unknown>, Record<string, unknown>]
      rows.push({ depth, base: label + open, candidate: label + open, state: 'same' })
      for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
        const next = list ? `${path}[${key}]` : pathOf(path, key)
        const name = list ? '' : `${key}: `
        if (Object.hasOwn(x, key) && Object.hasOwn(y, key)) walk(x[key], y[key], next, depth + 1, name)
        else if (Object.hasOwn(x, key)) one(x[key], 'base', depth + 1, name, 'missing')
        else one(y[key], 'candidate', depth + 1, name, 'added')
      }
      rows.push({ depth, base: close, candidate: close, state: 'same' })
    } else if (isList(a) || isList(b)) {
      one(a, 'base', depth, label, 'missing')
      one(b, 'candidate', depth, label, 'added')
    } else rows.push({ depth, base: label + JSON.stringify(a), candidate: label + JSON.stringify(b), state: states.get(path) ?? 'same' })
  }
  walk(base, candidate, '$', 0, '')
  return rows
}

export type Block = { rows: Row[]; hidden: boolean }
/** Long stretches without a difference are folded, except next to one. */
export function fold(rows: Row[], keep = 3): Block[] {
  const near = rows.map((_, i) => rows.slice(Math.max(0, i - keep), i + keep + 1).some(r => r.state !== 'same'))
  const blocks: Block[] = []
  rows.forEach((row, i) => {
    const last = blocks.at(-1)
    if (last && last.hidden === !near[i]) last.rows.push(row)
    else blocks.push({ rows: [row], hidden: !near[i] })
  })
  return blocks.map(b => ({ ...b, hidden: b.hidden && b.rows.length > 4 }))
}

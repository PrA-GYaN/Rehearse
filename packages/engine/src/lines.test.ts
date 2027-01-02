import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import type { TraceEvent } from '@rehearse/protocol'
import type { Finding } from './cause.ts'
import { Lines } from './lines.ts'

const root = mkdtempSync(path.join(tmpdir(), 'rehearse-lines-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const run = promisify(execFile)
const runner = path.join(import.meta.dirname, 'testing/run-traced.ts')
let count = 0
type Files = Record<string, string>

/** Really runs both versions, each in its own process, like a rehearsal does. */
async function find(base: Files, candidate: Files, until = Number.POSITIVE_INFINITY) {
  const dir = path.join(root, String(count++))
  for (const [version, files] of Object.entries({ base, candidate })) {
    mkdirSync(path.join(dir, version), { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, version, name), text)
  }
  const lines = await Lines.open(path.join(dir, 'base'), path.join(dir, 'candidate'))
  const trace = async (version: 'base' | 'candidate', name: string): Promise<TraceEvent> => {
    const [plan, out] = [path.join(dir, `${name}-plan.json`), path.join(dir, `${name}.json`)]
    writeFileSync(plan, JSON.stringify(lines.plan(version, [1])))
    await run(process.execPath, [runner, plan, out], { cwd: path.join(dir, version) })
    return JSON.parse(readFileSync(out, 'utf8'))
  }
  const [a, again, b] = await Promise.all([trace('base', 'a'), trace('base', 'again'), trace('candidate', 'b')])
  return lines.find(1, { base: a, again, candidate: b }, () => null, { base: until, candidate: until })
}

const PRICING = `export const PERCENT = 10
export function total(lines: { price: number; quantity: number }[]): number {
  return lines.reduce((sum, l) => sum + Math.round((l.price * (100 - PERCENT)) / 100) * l.quantity, 0)
}
`
const APP = `import { total } from './pricing.ts'
export default (query: () => void) => {
  const lines = [{ price: 105, quantity: 3 }, { price: 333, quantity: 1 }]
  query()
  const answer = { total: total(lines) }
  return answer
}
`

describe.concurrent('the exact line', () => {
  it('is the changed calculation, with the result of the whole line', async () => {
    const pricing = PRICING.replace(/ {2}return.*/, '  return Math.round((lines.reduce((sum, l) => sum + l.price * l.quantity, 0) * (100 - PERCENT)) / 100)')
    expect(await find({ 'app.ts': APP, 'pricing.ts': PRICING }, { 'app.ts': APP, 'pricing.ts': pricing })).toMatchObject({ file: 'pricing.ts', base: 3, candidate: 3, values: { base: 585, candidate: 583 } })
  })
  it('keeps counting lines after others were added', async () => {
    const pricing = PRICING.replace('export function', '/**\n * New text.\n */\nexport function').replace('Math.round', 'Math.floor')
    expect(await find({ 'app.ts': APP, 'pricing.ts': PRICING }, { 'app.ts': APP, 'pricing.ts': pricing })).toMatchObject({ file: 'pricing.ts', base: 3, candidate: 6 })
  })
  it('is the constant, not the line that uses it', async () => {
    expect(await find({ 'app.ts': APP, 'pricing.ts': PRICING }, { 'app.ts': APP, 'pricing.ts': PRICING.replace('= 10', '= 20') })).toMatchObject({ file: 'pricing.ts', base: 1, candidate: 1, name: 'PERCENT', values: { base: 10, candidate: 20 } })
  })
  it('is not a harmless rewrite that came before it in the same file', async () => {
    const base = `export default () => {
  const cents = [105, 333].reduce((sum, p) => sum + p, 0)
  const shipping = cents > 400 ? 0 : 500
  return cents + shipping
}
`
    const rewritten = base.replace(/ {2}const cents.*/, '  let cents = 0\n  for (const p of [105, 333]) cents = cents + p')
    expect(await find({ 'app.ts': base }, { 'app.ts': rewritten.replace('> 400', '> 500') })).toMatchObject({ base: 3, candidate: 4, values: { base: 0, candidate: 500 } })
  })
  it('is not a calculation in other units with the same result', async () => {
    const base = `const toCents = (euros: number) => {
  const x = euros * 100
  return Math.round(x)
}
export default () => {
  const price = toCents(12.5)
  return { price, tax: price * 0.2 }
}
`
    const candidate = base.replace('const x = euros * 100', 'const x = euros * 1000').replace('round(x)', 'round(x / 10)').replace('0.2', '0.25')
    expect(await find({ 'app.ts': base }, { 'app.ts': candidate })).toMatchObject({ base: 7, candidate: 7, name: 'tax' })
  })
  it('is an added check that ends the request early', async () => {
    const candidate = APP.replace('  query()', '  if (lines.length > 1) return { error: true }\n  query()')
    expect(await find({ 'app.ts': APP, 'pricing.ts': PRICING }, { 'app.ts': candidate, 'pricing.ts': PRICING })).toMatchObject({ file: 'app.ts', base: null, candidate: 4, values: null })
  })
  it('is an added line that changes data in place', async () => {
    const candidate = APP.replace('  query()\n', '  query()\n  lines.reverse()\n').replace(/total\(lines\)/, 'lines[0].price')
    const base = APP.replace(/total\(lines\)/, 'lines[0].price')
    expect(await find({ 'app.ts': base, 'pricing.ts': PRICING }, { 'app.ts': candidate, 'pricing.ts': PRICING })).toMatchObject({ base: null, candidate: 5 })
  })
  it('sees a change near the end of a long text', async () => {
    const base = `export default () => {\n  const text = ${JSON.stringify(`${'x'.repeat(900)}a`)}\n  return text\n}\n`
    expect(await find({ 'app.ts': base }, { 'app.ts': base.replace('xa"', 'xb"') })).toMatchObject({ base: 2, candidate: 2 })
  })
  it('ignores values that also change without a change in the code', async () => {
    const base = `export default () => {\n  const took = process.hrtime.bigint()\n  const price = 100\n  return { took, price }\n}\n`
    expect(await find({ 'app.ts': base }, { 'app.ts': base.replace('100', '200') })).toMatchObject({ base: 3, candidate: 3, name: 'price' })
  })
  it('still sees a changed query next to an ID that is new in every replay', async () => {
    const base = `import { randomUUID } from 'node:crypto'
const db = { query: (sql: string, values: string[]) => ({ rows: [sql, values.length] }) }
export default () => {
  const account = { id: randomUUID() }
  const { rows } = db.query('select 1 where id = $1 and account = $2', ['7', account.id])
  return rows
}
`
    const candidate = base.replace(' and account = $2', '').replace(`['7', account.id]`, `['7']`)
    expect(await find({ 'app.ts': base }, { 'app.ts': candidate })).toMatchObject({ base: 5, candidate: 5, name: 'db.query()' })
  })
  it('is never after the step that already was different', async () => {
    const base = `export default (query: () => void) => {\n  const a = 1\n  query()\n  const b = 1\n  query()\n  return b\n}\n`
    expect(await find({ 'app.ts': base }, { 'app.ts': base.replace('b = 1', 'b = 2') }, 0)).toBeNull()
  })
  it('is not claimed without evidence', async () => {
    // Two separate additions ran, and nothing says which of them matters.
    const candidate = APP.replace('  query()', '  lines.slice()\n  query()').replace('  return answer', '  lines.slice()\n  return answer')
    expect(await find({ 'app.ts': APP, 'pricing.ts': PRICING }, { 'app.ts': candidate, 'pricing.ts': PRICING })).toBeNull()
    expect(await find({ 'app.ts': APP, 'pricing.ts': PRICING }, { 'app.ts': `// other text\n${APP}`, 'pricing.ts': PRICING })).toBeNull()
  })
})

it('is the added or removed line of a step that only one version did', async () => {
  const dir = path.join(root, 'own')
  for (const [version, text] of [['base', 'a()\nsend()\n'], ['candidate', 'a()\nsend()\nsend()\n']] as const) {
    mkdirSync(path.join(dir, version), { recursive: true })
    writeFileSync(path.join(dir, version, 'app.ts'), text)
  }
  const finding = (base: string | null, candidate: string | null): Finding => ({ cause: { kind: 'missing-or-extra', key: '', text: '', after: null, at: { request: 1, what: 'job', base, candidate } }, requests: [1], knockOn: [], example: 1, changes: [] })
  const lines = await Lines.open(path.join(dir, 'base'), path.join(dir, 'candidate'))
  expect(lines.ownLine(finding('app.ts:2', 'app.ts:3'))).toMatchObject({ file: 'app.ts', base: null, candidate: 3 })
  expect(lines.ownLine(finding(null, 'app.ts:1'))).toBeNull()
  const back = await Lines.open(path.join(dir, 'candidate'), path.join(dir, 'base'))
  expect(back.ownLine(finding('app.ts:3', null))).toMatchObject({ base: 3, candidate: null })
})

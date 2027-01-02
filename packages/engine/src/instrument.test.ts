import { globSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { parse } from '@babel/parser'
import { expect, it } from 'vitest'
import { instrument } from './instrument.ts'

const root = path.resolve(import.meta.dirname, '../../..')
const files = globSync(['packages/*/src/**/*.ts', 'apps/demo-shop/src/*.ts', 'apps/api/src/*.ts', 'bench/**/*.ts'], { cwd: root })

it('keeps real files valid, and every line in its place', () => {
  expect(files.length).toBeGreaterThan(50)
  for (const file of files) {
    const text = readFileSync(path.join(root, file), 'utf8')
    const { code, sites } = instrument(file, text)
    expect(code.split('\n').length, file).toBe(text.split('\n').length)
    expect(code.replace(/__rehearse\(\d+,\(/g, '').replaceAll(')', ''), file).toBe(text.replace(/__rehearse\(\d+,\(/g, '').replaceAll(')', ''))
    expect(() => parse(stripTypeScriptTypes(code), { sourceType: 'module' }), file).not.toThrow()
    for (const s of sites) expect(text.slice(0, s.start).split('\n').length, file).toBe(s.line)
  }
})

/** Runs code with and without the wrapping. */
function both(text: string) {
  const noted: unknown[] = []
  const exec = (code: string) => new Function('__rehearse', code)((_: number, v: unknown) => { noted.push(v); return v })
  return { plain: exec(text), wrapped: exec(instrument('a.js', text).code), noted }
}
it.each([
  ['names of functions', 'const f = () => 1, g = { h: function () {} }, C = class {}; return [f.name, g.h.name, C.name]'],
  ['commas, spread and defaults', 'const f = (a, b = 2, ...c) => (a, b + c.length); return f(1, undefined, ...[3, 4])'],
  ['this, arguments and new.target', 'function A(x) { this.x = x ?? arguments.length; this.n = new.target === A } return { ...new A(5) }'],
  ['patterns', 'const { a: { b = 3 } = {}, ...rest } = { c: 1 }; let d; [d = b] = []; return [b, rest, d]'],
  ['optional calls', 'const o = { f: x => x }; return [o?.f?.(1), o.g?.(2)]'],
  ['generators', 'function* g() { const x = yield 1; return x } const i = g(); return [i.next().value, i.next(7).value]'],
  ['a return of an object over two lines', 'const f = () => ({\n a: 1 })\nreturn (\n f()\n)'],
  ['lines without a semicolon', 'let a = 1\na++\nconst b = a\nreturn b'],
  ['loops and switch', 'let n = 0; for (let i = 0; i < 3; i++) n += i; do { n-- } while (n > 1); switch (n) { case 1: return "one" }'],
])('does the same as before with %s', (_, text) => {
  const { plain, wrapped, noted } = both(text)
  expect(wrapped).toEqual(plain)
  expect(noted.length).toBeGreaterThan(0)
})
it('leaves the exports of CommonJS readable for Node', () => {
  const text = 'exports.a = 1\nmodule.exports = { a, b }\nmodule.exports = require("./x")\n'
  expect(instrument('a.cjs', text).code).toBe(text)
})
it('refuses what it cannot read', () => expect(() => instrument('a.ts', 'const = 1')).toThrow())

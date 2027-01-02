import { expect, it } from 'vitest'
import { copyOf } from './trace.ts'

it('copies simple values, lists and plain objects', () => {
  expect(copyOf({ a: [1, 'x', null, true], d: new Date(0) })).toEqual({ value: { a: [1, 'x', null, true], d: '1970-01-01T00:00:00.000Z' }, exact: true })
  expect(copyOf(undefined).value).toBe('(undefined)')
  expect(copyOf(Number.NaN).value).toBe('(NaN)')
})
it('never runs the code of the app', () => {
  const bomb = () => { throw new Error('ran') }
  const values = [{ get a() { return bomb() } }, new Proxy({}, { getPrototypeOf: bomb, ownKeys: bomb }), { toJSON: bomb }, new (class { get x() { return bomb() } })()]
  for (const v of values) expect(copyOf(v).exact).toBe(false)
})
it('stays small, and says what is missing', () => {
  const loop: Record<string, unknown> = {}
  loop.self = loop
  expect(copyOf(loop).exact).toBe(false)
  const big = copyOf(Array.from({ length: 1000 }, () => Array.from({ length: 1000 }, () => 'x')))
  expect(big.exact).toBe(false)
  expect(JSON.stringify(big.value).length).toBeLessThan(50_000)
})
it('keeps long texts apart', () => expect(copyOf(`${'x'.repeat(900)}a`).value).not.toBe(copyOf(`${'x'.repeat(900)}b`).value))

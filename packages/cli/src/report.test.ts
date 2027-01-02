import { expect, it } from 'vitest'
import { lineName } from './report.ts'

it('names a line by its new number, and says when one version does not have it', () => {
  const line = { file: 'src/a.ts', name: null, values: null, uses: [] }
  expect(lineName({ ...line, base: 7, candidate: 7 })).toBe('src/a.ts:7')
  expect(lineName({ ...line, base: 7, candidate: 9 })).toBe('src/a.ts:9 (line 7 in the old version)')
  expect(lineName({ ...line, base: 7, candidate: null })).toBe('src/a.ts:7 of the old version, which the new version does not have or run')
  expect(lineName({ ...line, base: null, candidate: 9 })).toBe('src/a.ts:9, which the old version does not have or run')
})

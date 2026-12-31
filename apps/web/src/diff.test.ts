import { expect, it } from 'vitest'
import { diffRows, fold } from './diff.ts'

const text = (a: unknown, b: unknown, d: Parameters<typeof diffRows>[2]) => diffRows(a, b, d).map(r => [r.state, r.base, r.candidate])

it('puts equal keys on one line, and marks only what was reported', () => {
  expect(text({ id: 1, at: 'x', items: [{ n: 1 }] }, { id: 1, at: 'y', items: [{ n: 2 }] }, [{ path: '$.items[0].n', kind: 'changed' }])).toEqual([
    ['same', '{', '{'], ['same', 'id: 1', 'id: 1'], ['same', 'at: "x"', 'at: "y"'], ['same', 'items: [', 'items: ['], ['same', '{', '{'],
    ['changed', 'n: 1', 'n: 2'], ['same', '}', '}'], ['same', ']', ']'], ['same', '}', '}'],
  ])
})
it('leaves the other side empty when something is missing or new', () => {
  expect(text({ a: [1], 'b c': 1 }, { a: [1, { x: 1 }], 'b c': 2 }, [{ path: '$["b c"]', kind: 'changed' }]).filter(r => r[0] !== 'same'))
    .toEqual([['added', null, '{'], ['added', null, 'x: 1'], ['added', null, '}'], ['changed', 'b c: 1', 'b c: 2']])
  expect(text('text', [1], [])).toEqual([['missing', '"text"', null], ['added', null, '['], ['added', null, '1'], ['added', null, ']']])
})
it('folds long stretches without a difference, and loses no row', () => {
  const list = Array.from({ length: 100 }, (_, i) => i)
  const rows = diffRows(list, list.with(50, -1), [{ path: '$[50]', kind: 'changed' }])
  const blocks = fold(rows)
  expect(blocks.map(b => [b.hidden, b.rows.length])).toEqual([[true, 48], [false, 7], [true, 47]])
  expect(blocks.flatMap(b => b.rows)).toEqual(rows)
})

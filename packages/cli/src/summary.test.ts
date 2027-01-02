import type { Rehearsal } from '@rehearse/engine'
import { describe, expect, it } from 'vitest'
import { code, formatFailure, formatSummary, plain } from './summary.ts'

const about = { recording: 'checkout', base: 'main', candidate: 'HEAD', commit: 'abcdef1234567', log: 'https://github.example/runs/42' }
const clean: Rehearsal = {
  total: 20, results: [], fidelity: { matched: 20, total: 20, mismatches: [] }, database: { differences: [], ignored: [], schemaChanges: [] }, background: [], unfinished: 0,
  candidateStopped: null, linesFailed: null, unstable: null, findings: [], coverage: { changed: 4, notRun: [], notLoaded: [], notChecked: [] }, extraQueries: [], details: new Map(),
}
const secretValue = 'jane@private.example'
const place = { request: 3, what: `select * from accounts where email = '${secretValue}'`, base: 'src/a.ts:1', candidate: 'src/a.ts:2' }
const changed: Rehearsal = {
  ...clean,
  results: [{ request: 3, method: 'GET', url: `/me?email=${secretValue}`, route: 'GET /me', swapped: 0, ignored: [], differences: [{ path: '$.email', kind: 'changed', base: secretValue, candidate: 'x' }] }],
  findings: [{ cause: { kind: 'different-query', key: 'q', at: place, after: place, text: 'The query at src/a.ts:2 was changed.', line: { file: 'src/a.ts', base: 8, candidate: 9, name: 'email', values: { base: secretValue, candidate: `private ${secretValue}` }, uses: [] } }, requests: [3], knockOn: [4], example: 3, changes: [{ route: 'GET /me', field: '$.email', kind: 'changed', count: 1 }] }],
  coverage: { changed: 4, notRun: [{ file: 'src/b.ts', from: 5, to: 7, lines: 3, version: 'candidate', name: 'refund' }], notLoaded: ['src/c.ts'], notChecked: [] },
  extraQueries: [{ route: 'GET /orders', query: `select '${secretValue}'`, location: 'src/o.ts:9', times: 40, timesBefore: 1, total: 41, totalBefore: 2, example: 9, requests: 1 }],
}

describe('the pull request summary', () => {
  it('shows findings, causes, coverage and extra queries', () => {
    const text = formatSummary(changed, about)
    for (const part of ['### Rehearse: 1 of 20 requests changed', '**1. Different query** (1 request, and 1 that failed because of them)', 'The query at src/a.ts:2 was changed.', 'First different line: `src/a.ts:9 (line 8 in the old version)`',
      '- `GET /me` `$.email`: changed (1x)', '**3 of 4 changed lines never ran**', '- `src/b.ts:5-7` in `refund`', '- `src/c.ts`', '`GET /orders` now makes up to 41 queries instead of 2', 'for commit `abcdef1`', '(https://github.example/runs/42)']) expect(text).toContain(part)
  })
  it('never shows a recorded value, query or output', () => {
    const everywhere: Rehearsal = {
      ...changed, background: [{ path: '$', kind: 'added', candidate: secretValue }], linesFailed: secretValue, unstable: [`GET /me ${secretValue}`], candidateStopped: { request: 4, reason: `the app crashed\n${secretValue}` },
      database: { differences: [{ path: `accounts #${secretValue}.name`, kind: 'missing', base: secretValue }], ignored: [], schemaChanges: [] },
      fidelity: { matched: 1, total: 20, mismatches: [{ request: 1, method: 'GET', url: `/${secretValue}`, ignored: [], differences: [{ path: '$', kind: 'changed', base: secretValue, candidate: 1 }] }] },
    }
    for (const r of [changed, everywhere]) expect(formatSummary(r, about)).not.toMatch(/private|jane|select/)
  })
  it('only says that nothing differs when that can be trusted', () => {
    expect(formatSummary(clean, about)).toContain('### Rehearse: no differences in 20 requests')
    expect(formatSummary(clean, about)).toContain('All 4 changed lines that could be checked ran.')
    expect(formatSummary({ ...clean, coverage: { changed: 0, notRun: [], notLoaded: [], notChecked: [] } }, about)).toContain('No JavaScript or TypeScript code of the app was changed.')
    const unreliable = formatSummary({ ...clean, fidelity: { matched: 1, total: 20, mismatches: [] } }, about)
    expect(unreliable).toContain('can’t be trusted')
    expect(unreliable).toContain('Only 5% of requests')
    expect(formatSummary({ ...clean, coverage: null }, about)).toContain('could not be measured')
    const stopped = formatSummary({ ...clean, coverage: null, database: null, candidateStopped: { request: 5, reason: 'x' } }, about)
    expect(stopped).toContain('### Rehearse: the new version stopped')
    expect(stopped).toContain('request 5 of 20')
    expect(formatSummary({ ...clean, database: { differences: [{ path: 'orders #1', kind: 'missing' }], ignored: [], schemaChanges: [] } }, about)).toContain('no answer changed, but something else did')
    expect(formatFailure(about)).toContain('the rehearsal failed')
  })
  it('stays short enough for a comment', () => {
    const many = <T>(x: T) => Array.from({ length: 500 }, () => x)
    const long = 'x'.repeat(5000)
    const [f, n, q] = [changed.findings[0], changed.coverage?.notRun[0], changed.extraQueries[0]]
    if (!f || !n || !q) throw new Error('incomplete example')
    const text = formatSummary({ ...changed, findings: many({ ...f, changes: many({ route: long, field: long, kind: 'changed' as const, count: 1 }) }), extraQueries: many({ ...q, route: long }), coverage: { changed: 1500, notRun: many({ ...n, file: long }), notLoaded: many(long), notChecked: many(long) } }, about)
    expect(text.length).toBeLessThan(60_000)
    expect(text).toContain('And 490 more findings.')
  })
  it('does not let names become links, mentions or HTML', () => {
    expect(code('a`b\n@team')).toBe('`` a`b @team ``')
    expect(plain('@team #1 <img> [a](https://x.example) `b`')).toBe('@\u200bteam #\u200b1 &lt;img&gt; \\[a\\](https:\u200b//x.example) \\`b\\`')
  })
})

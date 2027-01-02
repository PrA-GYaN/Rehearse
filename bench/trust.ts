/**
 * Measures how far a result can be trusted: false alarms on unchanged code and harmless refactors, and planted bugs found.
 *   pnpm bench:trust                       about 200 requests, without the bugs that are set aside
 *   pnpm bench:trust --held-out            also those, to measure and never to tune
 *   pnpm bench:trust --visitors 102 --repeat 10 --held-out   the full benchmark, 2,000 requests
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { loadRecording } from '../packages/engine/src/index.ts'
import { Results } from '../packages/results/src/index.ts'
import { createShop } from '../tests/fixture.ts'
import { startOutside } from '../tests/outside.ts'
import { BUGS, type Case, type ExpectedCause, type ExpectedWarning, REFACTORS, WARNINGS } from './cases.ts'
import { sendShopperTraffic } from './traffic/shoppers.ts'

const { values } = parseArgs({ options: {
  visitors: { type: 'string', default: '10' }, repeat: { type: 'string', default: '1' }, 'at-once': { type: 'string', default: '2' },
  'held-out': { type: 'boolean', default: false }, only: { type: 'string' },
} })
const wanted = (c: Case) => (values['held-out'] || !c.heldOut) && (!values.only || values.only.split(',').some(o => c.file.startsWith(o)))
const bugs = BUGS.filter(wanted), refactors = REFACTORS.filter(wanted), warnings = WARNINGS.filter(wanted)

interface Result { kind: 'unchanged' | 'refactor' | 'bug' | 'warning'; name: string; heldOut: boolean; ok: boolean; cause: boolean | null; /** Null when the change was not noticed at all. */ line: 'right' | 'wrong' | 'none' | null; exitCode: number; seconds: number; output: string }
const results: Result[] = []

/** Several rehearsals of the same branch can run at once, so only the number says which one this was. */
const savedAs = (output: string) => Number(/Saved as rehearsal (\d+)/.exec(output)?.[1] ?? 0)

/** The finding that affects the most must show the right cause. One further down does not count. */
function rightCause(dir: string, output: string, { kind, shows, file }: ExpectedCause): boolean {
  const results = new Results(path.join(dir, '.rehearse/results.db'), { readOnly: true })
  try {
    const run = results.rehearsal(savedAs(output))
    const cause = run && results.findings(run.id, { limit: 1, offset: 0 }).items[0]?.cause
    if (cause?.kind !== kind) return false
    const place = cause.at ?? cause.after
    if (shows.source === 'migration') return cause.key === 'migration'
    return shows.test(place?.what ?? '') && (!file || [place?.base, place?.candidate].some(l => l?.startsWith(`${file}:`)))
  } finally {
    results.close()
  }
}

/** Naming no line is a miss. Naming another one is worse, so they are counted apart. */
function rightLine(dir: string, output: string, { line: expected }: ExpectedCause): Result['line'] {
  const results = new Results(path.join(dir, '.rehearse/results.db'), { readOnly: true })
  try {
    const run = results.rehearsal(savedAs(output))
    const line = run && results.findings(run.id, { limit: 1, offset: 0 }).items[0]?.cause.line
    if (!line || !expected) return !line === !expected ? 'right' : line ? 'wrong' : 'none'
    return line.file === expected.file && line.base === expected.base && line.candidate === expected.candidate ? 'right' : 'wrong'
  } finally {
    results.close()
  }
}

/** With nothing expected, any warning is a false alarm. */
function rightWarning(dir: string, output: string, expected?: ExpectedWarning): boolean {
  const results = new Results(path.join(dir, '.rehearse/results.db'), { readOnly: true })
  try {
    const run = results.rehearsal(savedAs(output))
    const { coverage, extraQueries = [] } = run?.summary ?? {}
    if (!coverage || coverage.notLoaded.length || coverage.notChecked.length) return false
    if (!expected) return !coverage.notRun.length && !extraQueries.length
    if (expected.kind === 'extra-queries') return !coverage.notRun.length && extraQueries.length === 1 && extraQueries.every(q => q.route === expected.route && expected.shows.test(q.query) && q.location?.startsWith(`${expected.file}:`))
    return !extraQueries.length && coverage.notRun.every(r => r.file === expected.file) && expected.lines.every(l => coverage.notRun.some(r => r.from <= l && l <= r.to))
  } finally {
    results.close()
  }
}

/** One bug should give one finding. The report shows at most 10. */
const findings = (output: string) => {
  const [all, unknown] = [/^Finding \d+: /gm, /^Finding \d+: cause unknown/gm].map(r => output.match(r)?.length ?? 0)
  return `${all} finding${all === 1 ? '' : 's'}${unknown ? `, ${unknown} UNKNOWN` : ''}`
}

const outside = await startOutside()
const shop = await createShop(outside.env)
try {
  for (const [folder, cases] of [['bugs', bugs], ['refactors', refactors], ['warnings', warnings]] as const) {
    for (const c of cases) shop.branch(`${folder}-${c.file}`, () => shop.applyPatch(`bench/${folder}/${c.file}.patch`))
  }
  let sent = 0
  const recorded = await shop.record('trust', async url => { sent = await sendShopperTraffic(url, { visitors: Number(values.visitors), atOnce: 3 }) })
  if (recorded.code !== 0) throw new Error(recorded.output)
  const { exchanges } = loadRecording(path.join(shop.dir, '.rehearse/recordings/trust'))
  // A bug that the traffic never reaches would test the traffic, not Rehearse.
  const unreached = [...bugs, ...refactors, ...warnings].filter(c => !c.reached(exchanges))
  if (unreached.length) throw new Error(`the traffic does not suit: ${unreached.map(c => c.file).join(', ')}`)
  console.log(`Recorded ${sent} requests, which reach all ${bugs.length} bugs and ${refactors.length} refactors. ${warnings.length} more changes need a warning.\n`)

  const jobs: [Result['kind'], string, string, boolean][] = [
    ...(values.only ? [] : Array.from({ length: Number(values.repeat) }, (_, i) => ['unchanged', `Unchanged code, run ${i + 1}`, 'main', false] as [Result['kind'], string, string, boolean])),
    ...refactors.map(c => ['refactor', c.name, `refactors-${c.file}`, false] as [Result['kind'], string, string, boolean]),
    ...warnings.map(c => ['warning', c.name, `warnings-${c.file}`, c.heldOut === true] as [Result['kind'], string, string, boolean]),
    ...bugs.map(c => ['bug', c.name, `bugs-${c.file}`, c.heldOut === true] as [Result['kind'], string, string, boolean]),
  ]
  await Promise.all(Array.from({ length: Number(values['at-once']) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const [kind, name, branch, heldOut] = job
      const started = performance.now()
      const { code, output } = await shop.run('--recording', 'trust', '--base', 'main', '--candidate', branch, '--migrate', 'node src/migrate.ts')
      const expected = kind === 'bug' ? bugs.find(b => `bugs-${b.file}` === branch)?.cause : undefined
      const cause = expected && code === 1 ? rightCause(shop.dir, output, expected) : null
      const line = expected && code === 1 ? rightLine(shop.dir, output, expected) : null
      const result = { kind, name, heldOut, ok: kind === 'bug' ? code === 1 : code === 0 && rightWarning(shop.dir, output, warnings.find(w => `warnings-${w.file}` === branch)?.warns), cause, line, exitCode: code, seconds: (performance.now() - started) / 1000, output }
      results.push(result)
      console.log(`${result.ok ? 'ok    ' : 'WRONG '} ${kind.padEnd(9)} ${name} (${result.seconds.toFixed(0)} s)${cause === null ? '' : `${cause ? ', right cause' : ', WRONG CAUSE'}, ${line === 'right' ? 'right line' : line === 'none' ? 'NO LINE' : 'WRONG LINE'}, ${findings(output)}`}${heldOut ? ', set aside' : ''}`)
      if (cause !== null && (!cause || line !== 'right') && !heldOut) console.log(output.split('\n\n#')[0]?.trim().replace(/^/gm, '         '))
      if (!result.ok && !heldOut) console.log(output.trim().replace(/^/gm, '         '))
    }
  }))
} finally {
  await shop.destroy()
  outside.close()
}

const count = (kind: Result['kind']) => { const all = results.filter(r => r.kind === kind); return `${all.filter(r => r.ok).length} of ${all.length}` }
console.log(`\nUnchanged code without a false alarm: ${count('unchanged')}\nRefactors without a false alarm: ${count('refactor')}\nRight warnings: ${count('warning')}\nBugs caught: ${count('bug')}\nBugs with the right cause: ${results.filter(r => r.cause).length} of ${bugs.length}\nBugs with the right line: ${results.filter(r => r.line === 'right').length} of ${bugs.length}, and ${results.filter(r => r.line === 'wrong').length} with a wrong one`)
const file = path.resolve('.rehearse/bench/trust.json')
mkdirSync(path.dirname(file), { recursive: true })
writeFileSync(file, JSON.stringify(results.map(r => (r.heldOut ? { ...r, output: 'not kept, so that it is never tuned to' } : r)), null, 2))
// Up to 2 of the 20 bugs may be missed, but a false alarm never passes.
const missed = results.filter(r => r.kind === 'bug' && !r.ok).length
const wrongCause = results.filter(r => r.kind === 'bug' && !r.cause).length // up to 6 of the 20
const wrongLine = results.filter(r => r.line === 'wrong').length
process.exitCode = wrongCause > 6 || wrongLine > 2 || results.some(r => r.name === BUGS[0]?.name && r.line !== 'right') || results.some(r => r.kind !== 'bug' && !r.ok) || missed > 2 || results.some(r => r.exitCode === 2) ? 1 : 0

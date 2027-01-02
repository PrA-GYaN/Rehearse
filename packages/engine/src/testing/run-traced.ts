/** Runs the `app.ts` of the current folder as one request, with the agent's own tracing. Only used in tests. */
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { startTrace } from '../../../agent/src/trace.ts'

const [plan, out] = process.argv.slice(2) as [string, string]
let now: { request: number; step: number } | null = null
const finish = startTrace(plan, () => now)
const app = await import(pathToFileURL(path.resolve('app.ts')).href)
now = { request: 1, step: 0 }
try { await app.default(() => { if (now) now.step++ }) } catch {}
writeFileSync(out, JSON.stringify(finish()))

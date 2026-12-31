/** Measures replay speed and recording overhead on the demo shop. Takes about two minutes. */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { App, freePort } from '../packages/engine/src/index.ts'
import { createShop } from '../tests/fixture.ts'
import { sendSmokeTraffic } from './traffic/smoke.ts'

const ROUNDS = 40 // 2,000 requests
const shop = await createShop()
const p = (values: number[], q: number) => values.toSorted((a, b) => a - b)[Math.floor(values.length * q)] ?? 0

async function latencies(withAgent: boolean, block: number) {
  const port = await freePort()
  const env = { DATABASE_URL: shop.databaseUrl, PORT: String(port) }
  const url = `http://127.0.0.1:${port}`
  const command = ['node', 'src/server.ts']
  const app = withAgent
    ? new App({ command, cwd: shop.dir, env, mode: 'record', eventsFile: path.join(shop.dir, `overhead-${block}.ndjson`) })
    : spawn(command[0] as string, command.slice(1), { cwd: shop.dir, env: { ...process.env, ...env }, stdio: 'ignore' })
  for (;;) {
    try { await fetch(`${url}/products`); break } catch { await new Promise(r => setTimeout(r, 50)) }
  }
  await sendSmokeTraffic(url, 4) // warm up
  const times: number[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (...args) => {
    const t = performance.now()
    const res = await original(...args)
    times.push(performance.now() - t)
    return res
  }
  try { await sendSmokeTraffic(url, 12) } finally { globalThis.fetch = original }
  if (app instanceof App) await app.stop()
  else { app.kill(); await new Promise(r => app.once('exit', r)) }
  return times
}

try {
  const off: number[] = [], on: number[] = []
  for (let block = 0; block < 6; block++) { // alternate, so drift affects both equally
    const withAgent = block % 2 === 1
    ;(withAgent ? on : off).push(...await latencies(withAgent, block))
  }
  for (const [name, q] of [['p50', 0.5], ['p95', 0.95]] as const) {
    const a = p(off, q), b = p(on, q)
    console.log(`${name}: ${a.toFixed(2)} ms without agent, ${b.toFixed(2)} ms with (+${(b - a).toFixed(2)} ms, ${(((b - a) / a) * 100).toFixed(0)}%), ${on.length} requests each`)
  }

  shop.branch('rounding', () => shop.applyPatch('bench/bugs/01-rounding.patch'))
  const recorded = await shop.record('big', url => sendSmokeTraffic(url, ROUNDS))
  if (recorded.code !== 0) throw new Error(recorded.output)
  for (const candidate of ['main', 'rounding']) {
    const t = performance.now()
    const { code, output } = await shop.run('--recording', 'big', '--base', 'main', '--candidate', candidate)
    console.log(`\n=== main vs ${candidate}: ${((performance.now() - t) / 1000).toFixed(1)} s, exit code ${code}`)
    console.log(output.trim())
  }
} finally {
  await shop.destroy()
}

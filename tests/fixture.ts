import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { freePort, ReplayDatabase } from '../packages/engine/src/index.ts'

const root = path.resolve(import.meta.dirname, '..')
const shop = path.join(root, 'apps/demo-shop')
const cli = path.join(root, 'packages/cli/src/main.ts')

// A key for this run only, so tests never touch the user's own.
process.env.REHEARSE_SECRET = randomBytes(32).toString('hex')

// pnpm's test runner sets NODE_PATH, which would hide a dependency missing from package.json.
const { NODE_PATH: _, ...cleanEnv } = process.env

/** The demo shop in its own Git repository, with a database that acts as the real one. */
export async function createShop(services: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rehearse-shop-'))
  // Rehearse gets a temporary folder of its own, so a test can check that nothing is left in it.
  const temp = `${dir}-tmp`
  mkdirSync(temp)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' })
  cpSync(shop, dir, { recursive: true, filter: f => !f.includes('node_modules') })
  symlinkSync(path.join(shop, 'node_modules'), path.join(dir, 'node_modules'))
  git('init', '-q', '-b', 'main')
  git('add', 'src', 'package.json', 'migrations')
  git('commit', '-qm', 'shop')

  const db = await ReplayDatabase.start({ inMemory: true })
  execFileSync(process.execPath, ['src/migrate.ts'], { cwd: dir, env: { ...cleanEnv, DATABASE_URL: db.url } })

  return {
    dir, temp, databaseUrl: db.url,
    /** Creates a branch with one change, then goes back to main. */
    branch(name: string, change: (dir: string) => void) {
      git('checkout', '-qb', name)
      change(dir)
      git('add', 'src', 'migrations')
      git('commit', '-qm', name)
      git('checkout', '-q', 'main')
    },
    applyPatch: (file: string) => execFileSync('git', ['apply', path.join(root, file)], { cwd: dir }),
    async record(name: string, traffic: (url: string) => Promise<unknown>) {
      const port = await freePort()
      const child: ChildProcess = spawn(process.execPath, [cli, 'record', '--name', name, '--', 'node', 'src/server.ts'], {
        cwd: dir, env: { ...cleanEnv, ...services, TMPDIR: temp, DATABASE_URL: db.url, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      const exit = new Promise<number | null>(r => child.once('close', r))
      await new Promise<void>((resolve, reject) => {
        child.stderr?.on('data', d => { output += d; if (output.includes('Recording on port')) resolve() })
        void exit.then(() => reject(new Error(`record stopped early: ${output}`)))
      })
      try { await traffic(`http://127.0.0.1:${port}`) } finally { child.kill('SIGINT') }
      return { code: await exit, output }
    },
    run(...args: string[]) { return this.runWith({}, ...args) },
    runWith: (env: Record<string, string>, ...args: string[]) =>
      new Promise<{ code: number; output: string }>(resolve => {
        execFile(process.execPath, [cli, 'run', ...args], { cwd: dir, env: { ...cleanEnv, ...services, TMPDIR: temp, ...env } }, (error, stdout, stderr) =>
          resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr }))
      }),
    async destroy() {
      await db.stop()
      for (const d of [dir, temp]) rmSync(d, { recursive: true, force: true })
    },
  }
}

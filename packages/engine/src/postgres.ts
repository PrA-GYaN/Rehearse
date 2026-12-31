import { execFile, spawn } from 'node:child_process'
import { chmodSync, createReadStream, createWriteStream, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import pg from 'pg'

const exec = promisify(execFile)
const IMAGE = 'rehearse-postgres:17'
const dockerDir = path.resolve(import.meta.dirname, '../../../docker')

const docker = async (...args: string[]) => (await exec('docker', args, { maxBuffer: 1e7 })).stdout.trim()

let image: Promise<unknown> | undefined
const ensureImage = () => {
  image ??= docker('image', 'inspect', IMAGE).catch(() =>
    docker('build', '-t', IMAGE, '-f', path.join(dockerDir, 'postgres.Dockerfile'), dockerDir),
  )
  return image
}

/** Runs a command and waits for it, with a file as its input or output. */
async function runWithFile(args: string[], files: { input?: string; output?: string }, env: Record<string, string> = {}) {
  const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d })
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const copy = files.output ? pipeline(child.stdout, createWriteStream(files.output, { mode: 0o600 })) : undefined
  if (!copy) child.stdout.resume()
  if (files.input) await pipeline(createReadStream(files.input), child.stdin).catch(() => {})
  else child.stdin.end()
  const code = await exit
  await copy
  if (code !== 0) throw new Error(`docker ${args[0]} failed (${code}): ${stderr.trim()}`)
}

/** Copies a database into a file. It uses host networking so that `localhost` addresses work. */
export async function takeSnapshot(databaseUrl: string, file: string) {
  await ensureImage()
  await runWithFile(
    ['run', '--rm', '--network', 'host', '-e', 'DATABASE_URL', '--entrypoint', 'sh', IMAGE, '-c',
      'exec pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL"'],
    { output: file },
    { DATABASE_URL: databaseUrl }, // passed by name, so a password never shows in the process list
  )
}

/** A throwaway PostgreSQL server whose clock can be moved. */
export class ReplayDatabase {
  readonly url: string
  readonly #container: string
  readonly #clockDir: string

  private constructor(container: string, port: string, clockDir: string) {
    this.#container = container
    this.#clockDir = clockDir
    this.url = `postgres://postgres@127.0.0.1:${port}/app`
  }

  static async start(): Promise<ReplayDatabase> {
    await ensureImage()
    const clockDir = mkdtempSync(path.join(tmpdir(), 'rehearse-clock-'))
    chmodSync(clockDir, 0o755)
    writeFileSync(path.join(clockDir, 'now'), '+0\n')
    let container = ''
    try {
      container = await docker('run', '-d', '--rm', '--label', 'rehearse=1', '--memory', '512m',
        '-p', '127.0.0.1::5432', '-v', `${clockDir}:/clock:ro`, IMAGE)
      const port = (await docker('port', container, '5432/tcp')).split('\n')[0]?.split(':').at(-1) ?? ''
      const db = new ReplayDatabase(container, port, clockDir)
      await db.#ready()
      return db
    } catch (error) {
      if (container) await docker('rm', '-f', container).catch(() => {})
      rmSync(clockDir, { recursive: true, force: true })
      throw error
    }
  }

  async #ready() {
    const admin = this.url.replace(/app$/, 'postgres')
    for (const deadline = Date.now() + 30_000; ; ) {
      const client = new pg.Client({ connectionString: admin, connectionTimeoutMillis: 1000 })
      client.on('error', () => {})
      try {
        await client.connect()
        await client.query('create database app')
        await client.end()
        return
      } catch (error) {
        if (Date.now() > deadline) throw new Error('the replay database did not start', { cause: error })
        await new Promise(r => setTimeout(r, 100))
      }
    }
  }

  restore(file: string) {
    return runWithFile(
      ['exec', '-i', this.#container, 'pg_restore', '-h', '/var/run/postgresql', '-U', 'postgres', '-d', 'app',
        '--no-owner', '--no-privileges', '--exit-on-error'],
      { input: file },
    )
  }

  /** Moves the clock to a moment in the past. It keeps running from there. */
  setClock(at: number) {
    const file = path.join(this.#clockDir, 'now')
    writeFileSync(`${file}.tmp`, `${((at - Date.now()) / 1000).toFixed(3)}\n`)
    renameSync(`${file}.tmp`, file) // atomic, so the server never reads half a value
  }

  async stop() {
    await docker('rm', '-f', this.#container).catch(() => {})
    rmSync(this.#clockDir, { recursive: true, force: true })
  }
}

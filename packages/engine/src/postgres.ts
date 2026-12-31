import { spawn } from 'node:child_process'
import { chmodSync, createReadStream, createWriteStream, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import pg from 'pg'
import { docker, remove, track } from './docker.ts'

const IMAGE = 'rehearse-postgres:17-2' // raise the last number when the Dockerfile changes
const dockerDir = path.resolve(import.meta.dirname, '../../../docker')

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
  /** For the app. Without a network, it only works inside a container that shares this one's. */
  readonly url: string
  readonly container: string
  readonly #host: string
  readonly #port: number
  readonly #clockDir: string

  private constructor(container: string, host: string, port: number, clockDir: string) {
    this.container = container
    this.#host = host
    this.#port = port
    this.#clockDir = clockDir
    this.url = `postgres://postgres@127.0.0.1:${port}/app`
  }

  /** With `socketDir`, the server has no network and is reached through a socket in that folder. */
  static async start(socketDir?: string): Promise<ReplayDatabase> {
    await ensureImage()
    const clockDir = mkdtempSync(path.join(tmpdir(), 'rehearse-clock-'))
    chmodSync(clockDir, 0o755)
    writeFileSync(path.join(clockDir, 'now'), '+0\n')
    let container = ''
    try {
      container = await docker('run', '-d', '--rm', '--label', 'rehearse=1', '--memory', '512m',
        '-v', `${clockDir}:/clock:ro`,
        ...(socketDir ? ['--network', 'none', '-v', `${socketDir}:/shared`] : ['-p', '127.0.0.1::5432']), IMAGE,
        '-c', 'listen_addresses=*', '-c', 'fsync=off', '-c', 'shared_buffers=64MB',
        ...(socketDir ? ['-c', 'unix_socket_directories=/var/run/postgresql,/shared'] : []))
      track(container)
      const port = socketDir ? 5432 : Number((await docker('port', container, '5432/tcp')).split('\n')[0]?.split(':').at(-1))
      const db = new ReplayDatabase(container, socketDir ?? '127.0.0.1', port, clockDir)
      await db.#ready()
      return db
    } catch (error) {
      if (container) await remove(container)
      rmSync(clockDir, { recursive: true, force: true })
      throw error
    }
  }

  connect(timeoutMs = 10_000) {
    const client = new pg.Client({ host: this.#host, port: this.#port, user: 'postgres', database: 'app', connectionTimeoutMillis: timeoutMs })
    client.on('error', () => {})
    return client
  }

  async #ready() {
    for (const deadline = Date.now() + 60_000; ; ) {
      const client = this.connect(1000)
      try {
        await client.connect()
        await client.end()
        return
      } catch (error) {
        void client.end().catch(() => {})
        if (Date.now() > deadline) throw new Error('the replay database did not start', { cause: error })
        await new Promise(r => setTimeout(r, 100))
      }
    }
  }

  restore(file: string) {
    return runWithFile(
      ['exec', '-i', this.container, 'pg_restore', '-h', '/var/run/postgresql', '-U', 'postgres', '-d', 'app',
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
    await remove(this.container)
    rmSync(this.#clockDir, { recursive: true, force: true })
  }
}

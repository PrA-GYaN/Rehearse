import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readEvents } from '@rehearse/protocol'

const agentUrl = pathToFileURL(createRequire(import.meta.url).resolve('@rehearse/agent')).href

export interface AppOptions {
  command: string[]
  cwd: string
  eventsFile: string
  mode: 'record' | 'replay'
  env?: Record<string, string>
  /** Replay only: what the app's clock shows while it starts. */
  startAt?: number
  /** Show the app's output instead of keeping it for error messages. */
  showOutput?: boolean
}

/** The user's app, running with the agent loaded. */
export class App {
  output = ''
  port = 0
  /** Proves to the agent that a request comes from this replayer. New for every run. */
  readonly key = randomBytes(16).toString('hex')
  readonly #child: ChildProcess
  readonly exited: Promise<void>

  constructor(options: AppOptions) {
    const [bin, ...args] = options.command
    if (!bin) throw new Error('no command given to start the app')
    this.#child = spawn(bin, args, {
      cwd: options.cwd,
      stdio: ['ignore', options.showOutput ? 'inherit' : 'pipe', options.showOutput ? 'inherit' : 'pipe'],
      env: {
        ...process.env, ...options.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${agentUrl}`.trim(),
        REHEARSE_EVENTS: options.eventsFile, REHEARSE_MODE: options.mode,
        ...(options.mode === 'replay' ? { REHEARSE_KEY: this.key, REHEARSE_CLOCK: String(options.startAt ?? '') } : {}),
      },
    })
    const keep = (d: Buffer) => { this.output = (this.output + d).slice(-4000) }
    this.#child.stdout?.on('data', keep)
    this.#child.stderr?.on('data', keep)
    this.exited = new Promise(resolve => {
      this.#child.once('error', error => { this.output += error.message; resolve() })
      this.#child.once('exit', () => resolve())
    })
  }

  get running() {
    return this.#child.pid !== undefined && this.#child.exitCode === null && this.#child.signalCode === null
  }

  async listening(eventsFile: string, timeoutMs = 30_000) {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
      const event = readEvents(eventsFile).find(e => e.type === 'listening')
      if (event) {
        this.port = event.port
        return
      }
      if (!this.running) break
      await new Promise(r => setTimeout(r, 50))
    }
    throw new Error(`the app did not start listening${this.output ? `:\n${this.output.trim()}` : ''}`)
  }

  async stop() {
    if (this.running) this.#child.kill('SIGTERM')
    const timer = setTimeout(() => this.#child.kill('SIGKILL'), 10_000)
    await this.exited
    clearTimeout(timer)
  }
}

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

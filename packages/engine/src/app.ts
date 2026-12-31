import { type ChildProcess, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readEvents } from '@rehearse/protocol'
import { docker } from './docker.ts'

export const agentUrl = pathToFileURL(createRequire(import.meta.url).resolve('@rehearse/agent')).href

export interface AppOptions {
  command: string[]
  cwd: string
  eventsFile: string
  mode: 'record' | 'replay'
  env?: Record<string, string>
  key?: string
  /** Encrypts the events file. */
  fileKey?: Buffer
  /** Set when `command` starts a container, so that it can be stopped by name. */
  container?: string
  /** Show the app's output instead of keeping it for error messages. */
  showOutput?: boolean
}

export const agentEnv = (eventsFile: string, mode: 'record' | 'replay') => ({
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${agentUrl}`.trim(), REHEARSE_EVENTS: eventsFile, REHEARSE_MODE: mode,
})

/** On a slow disk, Docker may still create a container after the command that asked for it was stopped. */
async function removeLate(container: string) {
  for (let i = 0; i < 20; i++) {
    if (await docker('ps', '-aq', '--filter', `name=^${container}$`).catch(() => '')) return void await docker('rm', '-f', container).catch(() => {})
    await new Promise(r => setTimeout(r, 500))
  }
}

/** The user's app, running with the agent loaded. */
export class App {
  output = ''
  port = 0
  /** Proves to the agent that a request comes from this replayer. New for every run. */
  readonly key: string
  readonly #child: ChildProcess
  readonly #container: string | undefined
  readonly #fileKey: Buffer | undefined
  readonly exited: Promise<void>

  constructor(options: AppOptions) {
    this.key = options.key ?? ''
    const [bin, ...args] = options.command
    if (!bin) throw new Error('no command given to start the app')
    this.#container = options.container
    this.#fileKey = options.fileKey
    this.#child = spawn(bin, args, {
      cwd: options.cwd,
      stdio: ['ignore', options.showOutput ? 'inherit' : 'pipe', options.showOutput ? 'inherit' : 'pipe'],
      env: {
        ...process.env, ...agentEnv(options.eventsFile, options.mode), ...options.env,
        // The app gets the key of this recording only, never the user's own.
        REHEARSE_SECRET: undefined, REHEARSE_FILE_KEY: options.fileKey?.toString('hex'),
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

  get exitCode() { return this.#child.exitCode }

  get running() {
    return this.#child.pid !== undefined && this.#child.exitCode === null && this.#child.signalCode === null
  }

  async listening(eventsFile: string, timeoutMs = 30_000) {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
      const event = readEvents(eventsFile, this.#fileKey).find(e => e.type === 'listening')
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
    const starting = this.running && !this.port
    if (this.running) this.#child.kill('SIGTERM')
    const timer = setTimeout(() => {
      if (this.#container) void docker('rm', '-f', this.#container).catch(() => {})
      else this.#child.kill('SIGKILL')
    }, 40_000) // the agent first lets running requests and jobs finish
    await this.exited
    clearTimeout(timer)
    if (starting && this.#container) await removeLate(this.#container)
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

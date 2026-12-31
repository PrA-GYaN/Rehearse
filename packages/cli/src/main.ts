#!/usr/bin/env node
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { App, type Config, checkConfig, loadRecording, newRecordingKey, rehearse, removeAll, takeSnapshot } from '@rehearse/engine'
import { FORMAT_VERSION, type RecordingMeta, recordingFiles } from '@rehearse/protocol'
import { Results } from '@rehearse/results'
import { currentCommit, repoRoot, resolveVersion } from './git.ts'
import { openReport } from './open.ts'
import { exitCode, formatReport } from './report.ts'

const USAGE = `Usage:
  rehearse record --name <name> [--db <url>] -- <command that starts your app>
  rehearse run --recording <name> --base <branch or ./folder> --candidate <branch or ./folder>
               [--migrate <command that updates the database>]
  rehearse open [<rehearsal number>] [--port <number>] [--no-browser]

The database defaults to DATABASE_URL.
Exit codes: 0 no differences, 1 differences found, 2 the rehearsal itself failed, or can't be trusted.`

class UsageError extends Error {}
const required = (value: string | undefined, name: string) => {
  if (!value) throw new UsageError(`missing --${name}`)
  return value
}
const recordingDir = (root: string, name: string) => {
  if (!/^[\w-]+$/.test(name)) throw new UsageError('a recording name can only use letters, numbers, - and _')
  return path.join(root, '.rehearse', 'recordings', name)
}

/** The rules in your working folder count, not those in the versions that are compared. */
async function loadConfig(root: string): Promise<Config> {
  const file = [process.cwd(), root].map(dir => path.join(dir, 'rehearse.config.ts')).find(f => existsSync(f))
  return file ? checkConfig((await import(pathToFileURL(file).href)).default) : {}
}

async function record(args: string[]): Promise<number> {
  const split = args.indexOf('--')
  const command = split === -1 ? [] : args.slice(split + 1)
  if (!command.length) throw new UsageError('missing the command that starts your app, after --')
  const { values } = parseArgs({ args: args.slice(0, split), options: { name: { type: 'string' }, db: { type: 'string' } } })
  const databaseUrl = required(values.db ?? process.env.DATABASE_URL, 'db')
  const cwd = process.cwd()
  const root = repoRoot(cwd)
  const dir = recordingDir(root, required(values.name, 'name'))
  if (existsSync(dir)) throw new UsageError(`a recording with this name already exists: ${dir}`)

  const files = recordingFiles(dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(root, '.rehearse', '.gitignore'), '*\n')
  try {
    // The app isn't running yet, so nothing can change between the snapshot and the first request.
    const { key, ...keyInfo } = newRecordingKey()
    await takeSnapshot(databaseUrl, files.snapshot, key)
    const meta: RecordingMeta = {
      version: FORMAT_VERSION, name: path.basename(dir), startedAt: new Date().toISOString(),
      command, appDir: path.relative(root, cwd), commit: currentCommit(cwd), ...keyInfo,
    }
    writeFileSync(files.meta, JSON.stringify(meta, null, 2))
    const app = new App({ command, cwd, eventsFile: files.events, mode: 'record', fileKey: key, showOutput: true, env: { DATABASE_URL: databaseUrl } })
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void app.stop())
    await app.listening(files.events)
    console.error(`Recording on port ${app.port}. Press Ctrl+C to stop.`)
    await app.exited
    const { exchanges } = loadRecording(dir)
    console.error(`Saved ${exchanges.length} requests to ${dir}`)
    return 0
  } catch (error) {
    rmSync(dir, { recursive: true, force: true }) // created by this command, and unusable
    throw error
  }
}

async function run(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { recording: { type: 'string' }, base: { type: 'string' }, candidate: { type: 'string' }, migrate: { type: 'string' } } })
  const root = repoRoot(process.cwd())
  const dir = recordingDir(root, required(values.recording, 'recording'))
  if (!existsSync(dir)) throw new UsageError(`recording not found: ${values.recording}`)
  const { meta } = loadRecording(dir)
  const config = await loadConfig(root)
  // Without its containers the rehearsal fails, and then cleans up like after any other failure.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, removeAll)
  const names = { base: required(values.base, 'base'), candidate: required(values.candidate, 'candidate') }
  const base = resolveVersion(names.base, root, meta.appDir)
  try {
    const candidate = resolveVersion(names.candidate, root, meta.appDir)
    const results = new Results(path.join(root, '.rehearse', 'results.db'))
    const id = results.start({ recording: meta.name, ...names })
    try {
      const result = await rehearse(dir, { name: 'base', cwd: base.cwd }, { name: 'candidate', cwd: candidate.cwd }, { root, migrate: values.migrate, config })
      results.finish(id, result)
      console.log(`${formatReport(result)}\n\nSaved as rehearsal ${id}. To see it in your browser: rehearse open ${id}`)
      return exitCode(result)
    } catch (error) {
      results.fail(id, (error as Error).message)
      throw error
    } finally {
      results.close()
      candidate.cleanup()
    }
  } finally { base.cleanup() }
}

async function open(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, allowNegative: true, options: { port: { type: 'string', default: '0' }, browser: { type: 'boolean', default: true } } })
  const [id, port] = [positionals[0] === undefined ? null : Number(positionals[0]), Number(values.port)]
  if (positionals.length > 1 || (id !== null && !(Number.isSafeInteger(id) && id > 0))) throw new UsageError('open takes the number of one rehearsal')
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be a number up to 65535')
  await openReport(path.join(repoRoot(process.cwd()), '.rehearse', 'results.db'), id, { port, browser: values.browser })
  return 0
}

const [name, ...args] = process.argv.slice(2)
try {
  if (name === 'record') process.exitCode = await record(args)
  else if (name === 'run') process.exitCode = await run(args)
  else if (name === 'open') process.exitCode = await open(args)
  else throw new UsageError(name ? `unknown command: ${name}` : 'missing command')
} catch (error) {
  console.error(`Rehearsal failed: ${(error as Error).message}`)
  if (error instanceof UsageError) console.error(`\n${USAGE}`)
  process.exitCode = 2
}

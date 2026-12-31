#!/usr/bin/env node
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { App, loadRecording, rehearse, takeSnapshot } from '@rehearse/engine'
import { FORMAT_VERSION, type RecordingMeta, recordingFiles } from '@rehearse/protocol'
import { currentCommit, repoRoot, resolveVersion } from './git.ts'
import { formatReport, foundDifferences } from './report.ts'

const USAGE = `Usage:
  rehearse record --name <name> [--db <url>] -- <command that starts your app>
  rehearse run --recording <name> --base <branch or ./folder> --candidate <branch or ./folder>

The database defaults to DATABASE_URL.
Exit codes: 0 no differences, 1 differences found, 2 the rehearsal itself failed.`

class UsageError extends Error {}
const required = (value: string | undefined, name: string) => {
  if (!value) throw new UsageError(`missing --${name}`)
  return value
}
const recordingDir = (root: string, name: string) => {
  if (!/^[\w-]+$/.test(name)) throw new UsageError('a recording name can only use letters, numbers, - and _')
  return path.join(root, '.rehearse', 'recordings', name)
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
  try {
    // The app isn't running yet, so nothing can change between the snapshot and the first request.
    await takeSnapshot(databaseUrl, files.snapshot)
    const meta: RecordingMeta = {
      version: FORMAT_VERSION, name: path.basename(dir), startedAt: new Date().toISOString(),
      command, appDir: path.relative(root, cwd), commit: currentCommit(cwd),
    }
    writeFileSync(files.meta, JSON.stringify(meta, null, 2))
    const app = new App({ command, cwd, eventsFile: files.events, mode: 'record', showOutput: true, env: { DATABASE_URL: databaseUrl } })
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
  const { values } = parseArgs({ args, options: { recording: { type: 'string' }, base: { type: 'string' }, candidate: { type: 'string' } } })
  const root = repoRoot(process.cwd())
  const dir = recordingDir(root, required(values.recording, 'recording'))
  if (!existsSync(dir)) throw new UsageError(`recording not found: ${values.recording}`)
  const { meta } = loadRecording(dir)
  const base = resolveVersion(required(values.base, 'base'), root, meta.appDir)
  try {
    const candidate = resolveVersion(required(values.candidate, 'candidate'), root, meta.appDir)
    try {
      const result = await rehearse(dir, { name: 'base', cwd: base.cwd }, { name: 'candidate', cwd: candidate.cwd })
      console.log(formatReport(result))
      return foundDifferences(result) ? 1 : 0
    } finally { candidate.cleanup() }
  } finally { base.cleanup() }
}

const [name, ...args] = process.argv.slice(2)
try {
  if (name === 'record') process.exitCode = await record(args)
  else if (name === 'run') process.exitCode = await run(args)
  else throw new UsageError(name ? `unknown command: ${name}` : 'missing command')
} catch (error) {
  console.error(`Rehearsal failed: ${(error as Error).message}`)
  if (error instanceof UsageError) console.error(`\n${USAGE}`)
  process.exitCode = 2
}

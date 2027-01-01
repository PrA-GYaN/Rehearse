#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { App, type Config, checkConfig, loadRecording, newRecordingKey, type Rehearsal, rehearse, removeAll, takeSnapshot } from '@rehearse/engine'
import { FORMAT_VERSION, type RecordingMeta, recordingFiles } from '@rehearse/protocol'
import { Results } from '@rehearse/results'
import { currentCommit, repoRoot, resolveVersion } from './git.ts'
import { addToRunPage, findPullRequest, postComment } from './github.ts'
import { openReport } from './open.ts'
import { ask, deleteRecording, formatDeletion, formatList, inspect, listRecordings } from './recordings.ts'
import { exitCode, formatReport } from './report.ts'
import { type About, formatFailure, formatSummary } from './summary.ts'

const USAGE = `Usage:
  rehearse record --name <name> [--db <url>] -- <command that starts your app>
  rehearse run --recording <name> --base <branch or ./folder> --candidate <branch or ./folder>
               [--migrate <command that updates the database>] [--comment]
  rehearse open [<rehearsal number>] [--port <number>] [--no-browser]
  rehearse list
  rehearse delete <recording> [--yes]

The database defaults to DATABASE_URL.
--comment puts a summary on the pull request, in GitHub Actions.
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
  const { values } = parseArgs({ args, options: { recording: { type: 'string' }, base: { type: 'string' }, candidate: { type: 'string' }, migrate: { type: 'string' }, comment: { type: 'boolean', default: false } } })
  const about = { recording: required(values.recording, 'recording'), base: required(values.base, 'base'), candidate: required(values.candidate, 'candidate') }
  if (!values.comment) return (await compare(about, values.migrate)).code
  const pr = findPullRequest(process.env)
  const publish = async (format: (about: About) => string) => {
    const text = format({ ...about, commit: pr?.commit, log: pr?.log })
    try {
      addToRunPage(process.env, text)
      if (pr) console.error(`The comment on pull request ${pr.number} was ${await postComment(pr, about.recording, text)}.`)
      else console.error('This run is not for a pull request, so there is nowhere to comment.')
    } catch (error) {
      console.error(`WARNING: the summary could not be published: ${(error as Error).message}`) // the result itself still counts
    }
  }
  try {
    const { result, code } = await compare(about, values.migrate)
    await publish(a => formatSummary(result, a))
    return code
  } catch (error) {
    await publish(formatFailure) // otherwise the result of an earlier push would stay there
    throw error
  }
}

async function compare(names: { recording: string; base: string; candidate: string }, migrate: string | undefined): Promise<{ result: Rehearsal; code: number }> {
  const root = repoRoot(process.cwd())
  const dir = recordingDir(root, names.recording)
  if (!existsSync(dir)) throw new UsageError(`recording not found: ${names.recording}`)
  const { meta } = loadRecording(dir)
  const config = await loadConfig(root)
  // Without its containers the rehearsal fails, and then cleans up like after any other failure.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, removeAll)
  const base = resolveVersion(names.base, root, meta.appDir)
  try {
    const candidate = resolveVersion(names.candidate, root, meta.appDir)
    const results = new Results(path.join(root, '.rehearse', 'results.db'))
    const id = results.start({ ...names, recording: meta.name })
    try {
      const result = await rehearse(dir, { name: 'base', cwd: base.cwd }, { name: 'candidate', cwd: candidate.cwd }, { root, migrate, config })
      results.finish(id, result)
      console.log(`${formatReport(result)}\n\nSaved as rehearsal ${id}. To see it in your browser: rehearse open ${id}`)
      return { result, code: exitCode(result) }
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

function list(args: string[]): number {
  parseArgs({ args, options: {} })
  console.log(formatList(listRecordings(path.join(repoRoot(process.cwd()), '.rehearse', 'recordings'))))
  return 0
}

async function remove(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { yes: { type: 'boolean', default: false } } })
  const [name] = positionals
  if (!name || positionals.length > 1) throw new UsageError('delete takes the name of one recording')
  const dir = recordingDir(repoRoot(process.cwd()), name)
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`recording not found: ${name}`)
  console.error(formatDeletion(dir, inspect(dir)))
  const sure = values.yes || await ask('Delete it? (y/N) ')
  if (sure === null) throw new Error('nobody answered, so nothing was deleted. Add --yes to delete without a question')
  if (sure) deleteRecording(dir)
  console.error(sure ? `Deleted ${name}.` : 'Nothing was deleted.')
  return 0
}

const [name, ...args] = process.argv.slice(2)
try {
  if (name === 'record') process.exitCode = await record(args)
  else if (name === 'run') process.exitCode = await run(args)
  else if (name === 'open') process.exitCode = await open(args)
  else if (name === 'list') process.exitCode = list(args)
  else if (name === 'delete') process.exitCode = await remove(args)
  else throw new UsageError(name ? `unknown command: ${name}` : 'missing command')
} catch (error) {
  console.error(`${name === 'run' ? 'Rehearsal failed' : 'Failed'}: ${(error as Error).message}`)
  if (error instanceof UsageError) console.error(`\n${USAGE}`)
  process.exitCode = 2
}

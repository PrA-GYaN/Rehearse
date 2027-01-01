/** Shows and deletes saved recordings. */
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { loadRecording } from '@rehearse/engine'

export interface RecordingInfo { name: string; /** Null when its details can't be read. */ startedAt: string | null; requests: number | null; bytes: number; files: { name: string; bytes: number }[]; problem: string | null }

const filesIn = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()
  .map(name => ({ name, stat: lstatSync(path.join(dir, name)) })).filter(f => !f.stat.isDirectory()).map(f => ({ name: f.name, bytes: f.stat.size }))

/** A recording that can't be opened is still shown, because it takes up space and may have to be deleted. */
export function inspect(dir: string): RecordingInfo {
  const files = filesIn(dir)
  const about = { name: path.basename(dir), files, bytes: files.reduce((n, f) => n + f.bytes, 0) }
  try {
    const { meta, exchanges } = loadRecording(dir)
    return { ...about, startedAt: meta.startedAt, requests: exchanges.length, problem: null }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return { ...about, startedAt: null, requests: null, problem: missing ? 'its details are missing' : (error as Error).message }
  }
}

export function listRecordings(parent: string): RecordingInfo[] {
  if (!existsSync(parent)) return []
  return readdirSync(parent, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => inspect(path.join(parent, e.name)))
    .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '') || a.name.localeCompare(b.name))
}

export function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  const units = ['kB', 'MB', 'GB', 'TB']
  let [value, unit] = [bytes / 1000, 0]
  while (value >= 999.5 && unit < units.length - 1) { value /= 1000; unit++ }
  return `${value < 9.95 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}
const two = (n: number) => String(n).padStart(2, '0')
/** In the user's own time zone. */
const formatDate = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}` }

export function formatList(recordings: RecordingInfo[]): string {
  if (!recordings.length) return 'There are no recordings here yet. Make one with: rehearse record'
  const rows = [['NAME', 'DATE', 'REQUESTS', 'SIZE'], ...recordings.map(r => [r.name, r.startedAt ? formatDate(r.startedAt) : '-', r.requests === null ? '-' : String(r.requests), formatSize(r.bytes)])]
  const widths = [0, 1, 2, 3].map(i => Math.max(...rows.map(r => (r[i] as string).length)))
  const table = rows.map(r => r.map((cell, i) => (i < 2 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number))).join('  '))
  const problems = recordings.filter(r => r.problem).map(r => `${r.name} can't be used: ${r.problem}`)
  return [...table, ...(problems.length ? ['', ...problems] : [])].join('\n')
}

export const formatDeletion = (dir: string, r: RecordingInfo) => [
  `Recording ${r.name}${r.problem ? `, which can't be used: ${r.problem}` : `, from ${formatDate(r.startedAt as string)}, with ${r.requests} request${r.requests === 1 ? '' : 's'}`}`,
  `This removes ${dir} (${formatSize(r.bytes)}):`, ...r.files.map(f => `  ${f.name} (${formatSize(f.bytes)})`),
  'Saved results of its rehearsals are kept. The recording can\'t be brought back.',
].join('\n')

/** Null when there was nobody to answer. */
export function ask(question: string): Promise<boolean | null> {
  return new Promise(resolve => {
    const input = createInterface({ input: process.stdin, output: process.stderr })
    let answer: boolean | null = null
    input.once('close', () => resolve(answer))
    input.question(question, text => { answer = /^y(es)?$/i.test(text.trim()); input.close() })
  })
}

export const deleteRecording = (dir: string) => rmSync(dir, { recursive: true })

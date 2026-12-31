import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
export const docker = async (...args: string[]) => (await exec('docker', args, { maxBuffer: 1e7 })).stdout.trim()

const running = new Set<string>()
export const track = (container: string) => { running.add(container) }
export const remove = async (container: string) => {
  await docker('rm', '-f', container).catch(() => {}) // it may already be gone
  running.delete(container)
}
/** For when the user presses Ctrl+C. The rehearsal then fails, and cleans up after itself. */
export const removeAll = () => {
  if (running.size) try { execFileSync('docker', ['rm', '-f', ...running], { stdio: 'ignore' }) } catch {}
}

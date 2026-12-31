import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

export const repoRoot = (cwd: string) => {
  try { return git(cwd, 'rev-parse', '--show-toplevel') } catch { return cwd }
}
export const currentCommit = (cwd: string) => {
  try { return git(cwd, 'rev-parse', 'HEAD') } catch { return null }
}

/**
 * Finds the code for one side: an existing folder (`./somewhere`), or a branch or commit,
 * which is checked out in a temporary folder so the user's own files are never touched.
 */
export function resolveVersion(version: string, root: string, appDir: string): { cwd: string; cleanup: () => void } {
  if (/^[./]/.test(version)) {
    const dir = path.resolve(version)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`folder not found: ${version}`)
    return { cwd: dir, cleanup: () => {} }
  }
  let commit: string
  try {
    commit = git(root, 'rev-parse', '--verify', '--end-of-options', `${version}^{commit}`)
  } catch {
    throw new Error(`branch or commit not found: ${version}`)
  }
  const parent = mkdtempSync(path.join(tmpdir(), 'rehearse-code-'))
  const tree = path.join(parent, 'tree')
  const cleanup = () => {
    try { git(root, 'worktree', 'remove', '--force', tree) } catch {}
    rmSync(parent, { recursive: true, force: true })
  }
  try {
    git(root, 'worktree', 'add', '--detach', tree, commit)
    // Both sides use the installed packages. Changed dependencies are not supported yet.
    for (const dir of new Set(['', appDir])) {
      const source = path.join(root, dir, 'node_modules')
      const target = path.join(tree, dir, 'node_modules')
      if (existsSync(source) && existsSync(path.dirname(target)) && !existsSync(target)) symlinkSync(source, target)
    }
  } catch (error) {
    cleanup()
    throw error
  }
  return { cwd: path.join(tree, appDir), cleanup }
}

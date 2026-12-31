/** Runs one version of the app in a container that has no network at all. */
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { docker } from './docker.ts'

const IMAGE = `node:${process.versions.node.split('.')[0]}-slim`
const ownCode = path.resolve(import.meta.dirname, '../../..')
/** These describe this computer, not the app. */
const HOST_ONLY = /^(PATH|HOME|PWD|OLDPWD|SHELL|USER|LOGNAME|HOSTNAME|TMPDIR|TMP|TEMP|NODE_PATH|_|(LD|DOCKER|XDG|DBUS|SSH|PNPM|REHEARSE)_.*|npm_.*|BASH_FUNC.*)$/

let image: Promise<unknown> | undefined
const ensureImage = () => {
  image ??= docker('image', 'inspect', IMAGE).catch(() => docker('pull', '-q', IMAGE))
  return image
}

export interface Sandbox {
  /** The database container. The app shares its private network, which has no way out. */
  database: string
  /** The app's folder. It keeps its path, so code locations stay the same. */
  cwd: string
  /** The repository, for installed packages. The app can't change it. */
  root: string
  /** Shared with the replayer: sockets and recorded events. */
  shared: string
}

export async function sandboxArgs({ database, cwd, root, shared }: Sandbox, env: Record<string, string>, command: string[]) {
  await ensureImage()
  const name = `rehearse-app-${randomBytes(6).toString('hex')}`
  const modules = path.join(cwd, 'node_modules')
  const mounts = new Map<string, boolean>([[ownCode, false], [root, false]])
  if (existsSync(modules)) mounts.set(realpathSync(modules), false)
  mounts.set(cwd, true).set(shared, true)
  const names = Object.keys(process.env).filter(k => !HOST_ONLY.test(k) && !(k in env))
  const args = [
    'run', '--rm', '--init', '--name', name, '--label', 'rehearse=1', '--network', `container:${database}`,
    '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '1g', '--pids-limit', '512', '--workdir', cwd,
    ...[...mounts].flatMap(([dir, writable]) => ['--mount', `type=bind,src=${dir},dst=${dir}${writable ? '' : ',readonly'}`]),
    // Passed by name, so secrets never show in the process list.
    ...[...names, ...Object.keys(env)].flatMap(k => ['-e', k]),
    '-e', 'HOME=/tmp', '-e', `TZ=${process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    IMAGE, ...command,
  ]
  return { name, args }
}

/** The user's key for encrypted recordings. It is kept outside the project, so copying a project never copies it. */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { keyCheck, type RecordingMeta, recordingKey } from '@rehearse/protocol'

const keyFile = () => path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'rehearse', 'key')

function parse(text: string, from: string): Buffer {
  if (!/^[0-9a-f]{64}$/i.test(text.trim())) throw new Error(`the key in ${from} must be 64 hexadecimal characters`)
  return Buffer.from(text.trim(), 'hex')
}

function userKey(create: boolean): Buffer {
  if (process.env.REHEARSE_SECRET) return parse(process.env.REHEARSE_SECRET, 'REHEARSE_SECRET')
  const file = keyFile()
  if (!existsSync(file)) {
    if (!create) throw new Error(`the key for this recording was not found: ${file}`)
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    try {
      writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' }) // never replaces a key
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error // another recording was faster
    }
  }
  return parse(readFileSync(file, 'utf8'), file)
}

export function newRecordingKey(): { key: Buffer; salt: string; keyCheck: string } {
  const salt = randomBytes(16).toString('hex')
  const key = recordingKey(userKey(true), salt)
  return { key, salt, keyCheck: keyCheck(key) }
}

export function openRecordingKey(meta: RecordingMeta): Buffer {
  const key = recordingKey(userKey(false), meta.salt)
  if (keyCheck(key) !== meta.keyCheck) throw new Error('this recording was encrypted with another key')
  return key
}

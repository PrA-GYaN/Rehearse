/** Encrypts recordings. They hold passwords and tokens, because a login can't be replayed without them. */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { Transform, type TransformCallback } from 'node:stream'

const ALGORITHM = 'aes-256-gcm'
const [IV, TAG] = [12, 16]
export class DecryptError extends Error {
  override name = 'DecryptError'
}

/** Every recording has a key of its own, made from the user's key and the salt in the recording. */
export const recordingKey = (secret: Buffer, salt: string) => Buffer.from(hkdfSync('sha256', secret, Buffer.from(salt, 'hex'), 'rehearse recording', 32))
/** Tells a wrong key from a damaged file, without revealing the key. */
export const keyCheck = (key: Buffer) => createHash('sha256').update('rehearse key check').update(key).digest('hex').slice(0, 16)

/** `index` is part of the seal, so lines can't be removed, repeated or moved without notice. */
const about = (index: number) => Buffer.from(`line ${index}`)

export function sealLine(key: Buffer, text: string, index: number): string {
  const iv = randomBytes(IV)
  const cipher = createCipheriv(ALGORITHM, key, iv).setAAD(about(index))
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

export function openLine(key: Buffer, line: string, index: number): string {
  const sealed = Buffer.from(line, 'base64')
  try {
    const decipher = createDecipheriv(ALGORITHM, key, sealed.subarray(0, IV)).setAAD(about(index))
    decipher.setAuthTag(sealed.subarray(IV, IV + TAG))
    return Buffer.concat([decipher.update(sealed.subarray(IV + TAG)), decipher.final()]).toString('utf8')
  } catch (error) {
    throw new DecryptError('the recording is damaged or was changed', { cause: error })
  }
}

/** For a whole file: the IV, the encrypted data, then the seal. */
export function encryptStream(key: Buffer): Transform {
  const iv = randomBytes(IV)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  let started = false
  const start = (t: Transform) => { if (!started) t.push(iv); started = true }
  return new Transform({
    transform(chunk, _encoding, done) { start(this); done(null, cipher.update(chunk)) },
    flush(done) { start(this); this.push(cipher.final()); done(null, cipher.getAuthTag()) },
  })
}

/** Fails at the end if anything was changed, so use the output only after the stream has finished. */
export function decryptStream(key: Buffer): Transform {
  let decipher: ReturnType<typeof createDecipheriv> | undefined
  let held = Buffer.alloc(0) // the last bytes may be the seal
  return new Transform({
    transform(chunk: Buffer, _encoding, done: TransformCallback) {
      held = Buffer.concat([held, chunk])
      if (!decipher) {
        if (held.length < IV) return done()
        decipher = createDecipheriv(ALGORITHM, key, held.subarray(0, IV))
        held = held.subarray(IV)
      }
      const ready = held.length - TAG
      if (ready <= 0) return done()
      const out = decipher.update(held.subarray(0, ready))
      held = held.subarray(ready)
      done(null, out)
    },
    flush(done) {
      try {
        if (!decipher || held.length !== TAG) throw new Error('too short')
        ;(decipher as ReturnType<typeof createDecipheriv> & { setAuthTag(tag: Buffer): void }).setAuthTag(held)
        done(null, decipher.final())
      } catch (error) {
        done(new DecryptError('the database snapshot is damaged or was changed', { cause: error }))
      }
    },
  })
}

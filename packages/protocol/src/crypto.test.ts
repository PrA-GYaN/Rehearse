import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { expect, it } from 'vitest'
import { decryptStream, encryptStream, keyCheck, openLine, recordingKey, sealLine } from './crypto.ts'

const key = randomBytes(32)
const parts = (data: Buffer, size: number) => Readable.from(Array.from({ length: Math.ceil(data.length / size) }, (_, i) => data.subarray(i * size, (i + 1) * size)))

it('opens a line only in its own place and with its own key', () => {
  const line = sealLine(key, 'password: é', 3)
  expect(Buffer.from(line, 'base64').toString()).not.toContain('password')
  expect(openLine(key, line, 3)).toBe('password: é')
  expect(() => openLine(key, line, 4)).toThrow('damaged')
  expect(() => openLine(randomBytes(32), line, 3)).toThrow('damaged')
  expect(() => openLine(key, 'AAAA', 0)).toThrow('damaged')
})
it('returns a file unchanged, however it is cut into pieces', async () => {
  for (const size of [0, 1, 15, 16, 17, 5000]) {
    const data = randomBytes(size)
    const sealed = await buffer(parts(data, 999).pipe(encryptStream(key)))
    for (const piece of [1, 13, 100_000]) expect((await buffer(parts(sealed, piece).pipe(decryptStream(key)))).equals(data)).toBe(true)
  }
})
it('refuses a file that was changed or cut short', async () => {
  const sealed = await buffer(parts(randomBytes(500), 100).pipe(encryptStream(key)))
  const changed = Buffer.from(sealed)
  changed[200] = (changed[200] as number) ^ 1
  for (const bad of [changed, sealed.subarray(0, -1), sealed.subarray(0, 5)]) await expect(buffer(parts(bad, 64).pipe(decryptStream(key)))).rejects.toThrow('damaged')
})
it('gives every recording another key', () => {
  const [a, b] = [recordingKey(key, '00'), recordingKey(key, '01')]
  expect(a.equals(b)).toBe(false)
  expect(keyCheck(a)).not.toBe(keyCheck(b))
})

/**
 * Controls time and randomness while replaying, so both versions of the app see the same values.
 * Only installed in replay mode, which needs a one-time key and refuses to run in production.
 */
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'

/** Repeatable random bytes. Each source has its own stream, so an extra Math.random() can't shift a token. */
export class Randomness {
  readonly #seed: string
  readonly #streams = new Map<string, { block: number; left: Buffer }>()
  constructor(seed: string) { this.#seed = seed }

  bytes(source: string, size: number): Buffer {
    const stream = this.#streams.get(source) ?? { block: 0, left: Buffer.alloc(0) }
    this.#streams.set(source, stream)
    const parts = [stream.left]
    for (let have = stream.left.length; have < size; have += 32) {
      parts.push(crypto.createHash('sha256').update(`${this.#seed}:${source}:${stream.block++}`).digest())
    }
    const all = Buffer.concat(parts)
    stream.left = all.subarray(size)
    return Buffer.from(all.subarray(0, size))
  }
}

/** Reads and checks what replay mode needs. Throws rather than ever weakening a real app's randomness. */
export function replayKey(env: NodeJS.ProcessEnv): string {
  if (env.NODE_ENV === 'production') throw new Error('rehearse: replay mode is not allowed when NODE_ENV=production')
  if (!/^[0-9a-f]{32}$/.test(env.REHEARSE_KEY ?? '')) throw new Error('rehearse: replay mode can only be started by `rehearse run`')
  return env.REHEARSE_KEY as string
}

const RealDate = Date
const realNow = Date.now
let offset = 0
/** Moves the app's clock. It keeps running from there, like the database clock. */
export const setClock = (at: number) => { offset = at - realNow() }

export function installClock() {
  const now = () => realNow() + offset
  RealDate.now = now
  const ReplayDate = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
    apply: target => new target(now()).toString(),
  })
  RealDate.prototype.constructor = ReplayDate
  globalThis.Date = ReplayDate
}

/** `current` returns the randomness of the running request. Code outside a request shares one stream. */
export function installRandomness(current: () => Randomness | undefined) {
  const outside = new Randomness('outside')
  const bytes = (source: string, size: number) => (current() ?? outside).bytes(source, size)
  const fraction = (source: string) => Number(bytes(source, 8).readBigUInt64BE() >> 11n) / 2 ** 53
  const uuid = () => {
    const b = bytes('uuid', 16)
    b[6] = ((b[6] as number) & 0x0f) | 0x40
    b[8] = ((b[8] as number) & 0x3f) | 0x80
    return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
  }
  const fill = (target: ArrayBufferView, start = 0, end = target.byteLength) => {
    new Uint8Array(target.buffer, target.byteOffset + start, end - start).set(bytes('bytes', end - start))
    return target
  }

  Math.random = () => fraction('math')
  const real = { ...crypto }
  const patched: Record<string, unknown> = {
    randomUUID: uuid,
    randomBytes(size: number, callback?: (error: null, data: Buffer) => void) {
      // Let Node report invalid sizes in its own way.
      if (!Number.isInteger(size) || size < 0 || size > 2 ** 31 - 1) return (real.randomBytes as any)(size, callback)
      const data = bytes('bytes', size)
      if (!callback) return data
      setImmediate(callback, null, data)
    },
    randomInt(min: number, max?: any, callback?: any) {
      if (typeof max !== 'number') [min, max, callback] = [0, min, max]
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max <= min) return (real.randomInt as any)(min, max, callback)
      const value = min + Math.floor(fraction('int') * (max - min))
      if (!callback) return value
      setImmediate(callback, null, value)
    },
    randomFillSync(target: ArrayBufferView, start = 0, size?: number) {
      const unit = (target as Uint8Array).BYTES_PER_ELEMENT ?? 1
      return fill(target, start * unit, size === undefined ? undefined : (start + size) * unit)
    },
    randomFill(target: ArrayBufferView, ...rest: any[]) {
      const callback = rest.pop()
      ;(patched.randomFillSync as any)(target, ...rest)
      setImmediate(callback, null, target)
    },
  }
  // `crypto.getRandomValues` in node:crypto is read-only, but it uses this object.
  Object.assign(Object.getPrototypeOf(globalThis.crypto), { randomUUID: uuid, getRandomValues: (target: ArrayBufferView) => fill(target) })
  Object.assign(crypto, patched)
  syncBuiltinESMExports() // so `import { randomUUID } from 'node:crypto'` sees the change too
}

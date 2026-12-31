/** Links background jobs in `pg-boss` to the request that started them, and knows when they are finished. */
import { createRequire } from 'node:module'
import path from 'node:path'

export interface JobRun<C> { name: string; origin: C | null; /** Where the job was queued. */ location: string | null; run: () => unknown }

export class Jobs<C> {
  readonly #origins = new Map<string, C>()
  readonly #locations = new Map<string, string | null>()
  /** Jobs that a request is waiting for: ID and queue name. */
  readonly #waiting = new Map<string, string>()
  readonly #early = new Set<string>()
  readonly #attempted = new Set<string>()
  readonly #workers = new Map<string, { boss: any; id: string }[]>()

  get unfinished() { return [...this.#waiting.values()] }
  forget() { this.#waiting.clear() }

  /** Makes workers look for jobs now, instead of at their next poll. */
  wake() {
    for (const name of new Set(this.#waiting.values())) {
      for (const { boss, id } of this.#workers.get(name) ?? []) boss.notifyWorker?.(id)
    }
  }

  /** Retries happen at moments that differ in every replay, so a replay runs only the first attempt. */
  install({ firstAttemptOnly }: { firstAttemptOnly: boolean }, current: () => C | undefined, callSite: () => string | null, execute: (job: JobRun<C>) => unknown) {
    let PgBoss: any
    try {
      const module = createRequire(path.join(process.cwd(), 'package.json'))('pg-boss')
      PgBoss = module.PgBoss ?? module.default ?? module
    } catch {
      return // the app doesn't use pg-boss
    }
    const jobs = this
    const { send, work } = PgBoss.prototype
    PgBoss.prototype.send = async function (...args: any[]) {
      const origin = current()
      const location = origin ? callSite() : null // before the first await, while the caller is still known
      const id = await send.apply(this, args)
      const [name, options] = typeof args[0] === 'string' ? [args[0], args[2]] : [args[0]?.name, args[0]?.options]
      if (!id || !origin) return id
      jobs.#origins.set(id, origin)
      jobs.#locations.set(id, location)
      // Delayed jobs, and jobs for another process, are not part of this request.
      if (!options?.startAfter && jobs.#workers.has(name) && !jobs.#early.delete(id)) jobs.#waiting.set(id, name)
      return id
    }
    PgBoss.prototype.work = async function (name: string, ...rest: any[]) {
      const handler = rest.pop()
      const wrapped = async (batch: any, ...more: any[]) => {
        const ids: string[] = [batch].flat().map(j => j?.id)
        const origin = ids.map(id => jobs.#origins.get(id)).find(o => o !== undefined) ?? null
        if (firstAttemptOnly) {
          if (ids.some(id => jobs.#attempted.has(id))) throw new Error('rehearse: retries are not replayed')
          for (const id of ids) jobs.#attempted.add(id)
        }
        try {
          return await execute({ name, origin, location: ids.map(id => jobs.#locations.get(id)).find(l => l !== undefined) ?? null, run: () => handler(batch, ...more) })
        } finally {
          for (const id of ids) if (!jobs.#waiting.delete(id) && !origin) jobs.#early.add(id)
        }
      }
      const id = await work.call(this, name, ...rest, wrapped)
      jobs.#workers.set(name, [...(jobs.#workers.get(name) ?? []), { boss: this, id }])
      return id
    }
  }
}

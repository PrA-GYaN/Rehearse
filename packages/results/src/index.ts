/** Saves finished rehearsals in one local file, `.rehearse/results.db`, for the report to read. */
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { type Cause, type Change, type Coverage, DATABASE, type Difference, type ExtraQueries, fieldOf, isReliable, type Rehearsal, type RequestDetails } from '@rehearse/engine'

const VERSION = 2
const SCHEMA = `
  create table rehearsals (
    id integer primary key, recording text not null, base text not null, candidate text not null,
    status text not null check (status in ('running', 'done', 'failed')), error text, started_at text not null, finished_at text,
    total int, replayed int, changed int, fidelity real, reliable int, summary text
  );
  create table findings (
    id integer primary key, rehearsal_id int not null references rehearsals on delete cascade, position int not null,
    kind text not null, cause text not null, example int, request_count int not null, knock_on_count int not null, changes text not null
  );
  create table requests (
    rehearsal_id int not null references rehearsals on delete cascade, no int not null, method text not null, url text not null, route text not null,
    changed int not null, finding_id int references findings on delete cascade, knock_on int not null, details text, primary key (rehearsal_id, no)
  ) without rowid;
  create table differences (
    id integer primary key, rehearsal_id int not null references rehearsals on delete cascade, request_no int, path text not null, field text not null, kind text not null, base text, candidate text
  );
  create table ignored (
    rehearsal_id int not null references rehearsals on delete cascade, route text not null, field text not null, reason text not null, count int not null,
    primary key (rehearsal_id, route, field, reason)
  ) without rowid;
  create index findings_by_rehearsal on findings (rehearsal_id, position);
  create index requests_by_finding on requests (finding_id);
  create index differences_by_request on differences (rehearsal_id, request_no);
`

export interface RehearsalRow {
  id: number; recording: string; base: string; candidate: string; status: 'running' | 'done' | 'failed'; error: string | null
  startedAt: string; finishedAt: string | null; total: number | null; replayed: number | null; changed: number | null; fidelity: number | null; reliable: boolean | null
}
export interface Summary { schemaChanges: string[]; databaseCompared: boolean; databaseDifferences: number; unfinished: number; unstable: string[] | null; candidateStopped: Rehearsal['candidateStopped']; /** Missing in results from before this was measured. */ coverage?: Coverage | null; extraQueries?: ExtraQueries[] }
export interface FindingRow { id: number; kind: Cause['kind']; cause: Cause; example: number | null; requestCount: number; knockOnCount: number; changes: Change[] }
export interface RequestRow { no: number; method: string; url: string; route: string; changed: boolean; findingId: number | null; knockOn: boolean }
export interface Page<T> { total: number; items: T[] }
export interface Paging { limit: number; offset: number }

const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value))
const parse = (text: unknown) => (typeof text === 'string' ? JSON.parse(text) : undefined)
const differenceOf = (r: any): Difference & { requestNo: number | null } => ({
  requestNo: r.request_no, path: r.path, kind: r.kind, ...(r.base === null ? {} : { base: parse(r.base) }), ...(r.candidate === null ? {} : { candidate: parse(r.candidate) }),
})
/** Finds the text itself: `%` and `_` have no special meaning. */
const contains = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`

export class Results {
  readonly #db: DatabaseSync

  constructor(file: string, { readOnly = false } = {}) {
    if (readOnly && !existsSync(file)) throw new Error(`no results were found: ${file}`)
    if (!readOnly) mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    this.#db = new DatabaseSync(file, { readOnly, timeout: 10_000 }) // several rehearsals may save at the same time
    if (!readOnly) {
      chmodSync(file, 0o600)
      this.#transaction(() => {
        if (this.#version() !== 0) return
        this.#db.exec(SCHEMA)
        this.#db.exec(`pragma user_version = ${VERSION}`)
      })
    }
    if (this.#version() !== VERSION) throw new Error(`the results in ${file} were saved by another version of Rehearse. Delete the file to start again`)
  }

  #version = () => Number((this.#db.prepare('pragma user_version').get() as { user_version: number }).user_version)
  #all = (sql: string, ...values: SQLInputValue[]) => this.#db.prepare(sql).all(...values) as any[]
  #get = (sql: string, ...values: SQLInputValue[]) => this.#db.prepare(sql).get(...values) as any

  #transaction<T>(work: () => T): T {
    this.#db.exec('begin immediate')
    try {
      const result = work()
      this.#db.exec('commit')
      return result
    } catch (error) {
      this.#db.exec('rollback')
      throw error
    }
  }

  close() { this.#db.close() }

  start(about: { recording: string; base: string; candidate: string }): number {
    return Number(this.#db.prepare(`insert into rehearsals(recording, base, candidate, status, started_at) values (?, ?, ?, 'running', ?)`)
      .run(about.recording, about.base, about.candidate, new Date().toISOString()).lastInsertRowid)
  }

  fail(id: number, error: string) {
    this.#db.prepare(`update rehearsals set status = 'failed', error = ?, finished_at = ? where id = ?`).run(error, new Date().toISOString(), id)
  }

  finish(id: number, r: Rehearsal) {
    this.#transaction(() => {
      const findingOf = new Map<number, { id: number; knockOn: boolean }>()
      const addFinding = this.#db.prepare('insert into findings(rehearsal_id, position, kind, cause, example, request_count, knock_on_count, changes) values (?, ?, ?, ?, ?, ?, ?, ?)')
      r.findings.forEach((f, i) => {
        const finding = Number(addFinding.run(id, i, f.cause.kind, JSON.stringify(f.cause), f.example, f.requests.length, f.knockOn.length, JSON.stringify(f.changes)).lastInsertRowid)
        for (const no of f.requests) findingOf.set(no, { id: finding, knockOn: false })
        for (const no of f.knockOn) findingOf.set(no, { id: finding, knockOn: true })
      })
      const addDifference = this.#db.prepare('insert into differences(rehearsal_id, request_no, path, field, kind, base, candidate) values (?, ?, ?, ?, ?, ?, ?)')
      const differ = (no: number | null, d: Difference) => { addDifference.run(id, no, d.path, fieldOf(d.path), d.kind, json(d.base), json(d.candidate)) }
      const addIgnored = this.#db.prepare('insert into ignored values (?, ?, ?, ?, 1) on conflict do update set count = count + 1')
      const addRequest = this.#db.prepare('insert into requests values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      for (const x of r.results) {
        const finding = findingOf.get(x.request)
        addRequest.run(id, x.request, x.method, x.url, x.route, Number(x.differences.length > 0), finding?.id ?? null, Number(finding?.knockOn ?? false), json(r.details.get(x.request)))
        for (const d of x.differences) differ(x.request, d)
        for (const i of x.ignored) addIgnored.run(id, x.route, fieldOf(i.path), i.reason)
      }
      for (const d of [...(r.database?.differences ?? []), ...r.background]) differ(null, d)
      for (const i of r.database?.ignored ?? []) addIgnored.run(id, DATABASE, fieldOf(i.path), i.reason)
      const summary: Summary = {
        schemaChanges: r.database?.schemaChanges ?? [], databaseCompared: r.database !== null, databaseDifferences: r.database?.differences.length ?? 0,
        unfinished: r.unfinished, unstable: r.unstable, candidateStopped: r.candidateStopped, coverage: r.coverage, extraQueries: r.extraQueries,
      }
      this.#db.prepare(`update rehearsals set status = 'done', finished_at = ?, total = ?, replayed = ?, changed = ?, fidelity = ?, reliable = ?, summary = ? where id = ?`).run(
        new Date().toISOString(), r.total, r.results.length, r.results.filter(x => x.differences.length).length, r.fidelity.matched / r.fidelity.total, Number(isReliable(r.fidelity)), JSON.stringify(summary), id)
    })
  }

  #row = (r: any): RehearsalRow => ({
    id: r.id, recording: r.recording, base: r.base, candidate: r.candidate, status: r.status, error: r.error, startedAt: r.started_at, finishedAt: r.finished_at,
    total: r.total, replayed: r.replayed, changed: r.changed, fidelity: r.fidelity, reliable: r.reliable === null ? null : Boolean(r.reliable),
  })
  #page<T>(from: string, order: string, columns: string, values: SQLInputValue[], { limit, offset }: Paging, map: (row: any) => T): Page<T> {
    return { total: this.#get(`select count(*) as n from ${from}`, ...values).n, items: this.#all(`select ${columns} from ${from} order by ${order} limit ? offset ?`, ...values, limit, offset).map(map) }
  }

  rehearsals = (paging: Paging) => this.#page('rehearsals', 'id desc', '*', [], paging, this.#row)

  rehearsal(id: number): (RehearsalRow & { summary: Summary | null; findingCount: number }) | null {
    const row = this.#get('select * from rehearsals where id = ?', id)
    return row ? { ...this.#row(row), summary: parse(row.summary) ?? null, findingCount: this.#get('select count(*) as n from findings where rehearsal_id = ?', id).n } : null
  }

  #finding = (r: any): FindingRow => ({ id: r.id, kind: r.kind, cause: parse(r.cause), example: r.example, requestCount: r.request_count, knockOnCount: r.knock_on_count, changes: parse(r.changes) })
  findings(rehearsal: number, { kind, search, ...paging }: Paging & { kind?: string | undefined; search?: string | undefined }): Page<FindingRow> {
    const where = ['rehearsal_id = ?', ...(kind ? ['kind = ?'] : []), ...(search ? [`(cause like ? escape '\\' or changes like ? escape '\\')`] : [])]
    return this.#page(`findings where ${where.join(' and ')}`, 'position', '*', [rehearsal, ...(kind ? [kind] : []), ...(search ? [contains(search), contains(search)] : [])], paging, this.#finding)
  }
  finding(id: number): (FindingRow & { rehearsalId: number }) | null {
    const row = this.#get('select * from findings where id = ?', id)
    return row ? { ...this.#finding(row), rehearsalId: row.rehearsal_id } : null
  }

  #request = (r: any): RequestRow => ({ no: r.no, method: r.method, url: r.url, route: r.route, changed: Boolean(r.changed), findingId: r.finding_id, knockOn: Boolean(r.knock_on) })
  requests(rehearsal: number, { changed, finding, route, search, ...paging }: Paging & { changed?: boolean | undefined; finding?: number | undefined; route?: string | undefined; search?: string | undefined }): Page<RequestRow> {
    const where: [string, SQLInputValue][] = [['rehearsal_id = ?', rehearsal]]
    if (changed !== undefined) where.push(['changed = ?', Number(changed)])
    if (finding !== undefined) where.push(['finding_id = ?', finding])
    if (route) where.push(['route = ?', route])
    if (search) where.push([`method || ' ' || url like ? escape '\\'`, contains(search)])
    return this.#page(`requests where ${where.map(w => w[0]).join(' and ')}`, 'no', 'no, method, url, route, changed, finding_id, knock_on', where.map(w => w[1]), paging, this.#request)
  }
  request(rehearsal: number, no: number): (RequestRow & { details: RequestDetails | null; differences: Difference[] }) | null {
    const row = this.#get('select * from requests where rehearsal_id = ? and no = ?', rehearsal, no)
    if (!row) return null
    const differences = this.#all('select * from differences where rehearsal_id = ? and request_no = ? order by id', rehearsal, no).map(differenceOf)
    return { ...this.#request(row), details: parse(row.details) ?? null, differences: differences.map(({ requestNo: _, ...d }) => d) }
  }

  /** Differences in the final database, and in calls made outside any request. */
  databaseDifferences = (rehearsal: number, paging: Paging) => this.#page('differences where rehearsal_id = ? and request_no is null', 'id', '*', [rehearsal], paging, r => { const { requestNo: _, ...d } = differenceOf(r); return d as Difference })
  findingDifferences = (finding: number, paging: Paging) =>
    this.#page('differences d join requests r on r.rehearsal_id = d.rehearsal_id and r.no = d.request_no where r.finding_id = ?', 'd.id', 'd.*', [finding], paging, differenceOf)
  ignored = (rehearsal: number): { route: string; field: string; reason: string; count: number }[] =>
    this.#all('select route, field, reason, count from ignored where rehearsal_id = ? order by route, field, reason', rehearsal).map(r => ({ ...r }))
}

/** Compares what both versions left in the database. */
import type pg from 'pg'
import { type Comparison, compareValues, type SameValue } from './compare.ts'
import { type IdMap, isOpaque } from './ids.ts'

export interface DatabaseComparison extends Comparison {
  /** Tables and columns that a migration added, removed or changed. Information, not a difference. */
  schemaChanges: string[]
}
interface Table { columns: Map<string, string>; key: string[]; references: Map<string, string> }
type Row = Record<string, unknown>

/** The job queue's own tables. Their effects are compared, their bookkeeping is not. */
const SKIPPED_SCHEMAS = ['pgboss']
/** Where migration tools note what they have run. A new migration always changes these. */
const MIGRATION_TABLES = ['migrations', 'schema_migrations', 'pgmigrations', 'knex_migrations', 'knex_migrations_lock', '_prisma_migrations', '__drizzle_migrations', 'SequelizeMeta']
const NEW = 'random values, new in both versions'
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
const label = (table: string) => table.replace(/^public\./, '')

async function readTables(db: pg.Client): Promise<Map<string, Table>> {
  const { rows } = await db.query(`
    select n.nspname || '.' || c.relname as "table", a.attname as "column", format_type(a.atttypid, a.atttypmod) as type,
      coalesce(a.attnum = any(p.conkey), false) as "isKey", f.nspname || '.' || t.relname as "references"
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    left join pg_constraint p on p.conrelid = c.oid and p.contype = 'p'
    left join pg_constraint r on r.conrelid = c.oid and r.contype = 'f' and r.conkey = array[a.attnum]
    left join pg_class t on t.oid = r.confrelid left join pg_namespace f on f.oid = t.relnamespace
    where c.relkind in ('r', 'p') and not c.relispartition and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' and n.nspname <> all($1) and c.relname <> all($2)
    order by 1, a.attnum`, [SKIPPED_SCHEMAS, MIGRATION_TABLES])
  const tables = new Map<string, Table>()
  for (const r of rows) {
    const table: Table = tables.get(r.table) ?? { columns: new Map(), key: [], references: new Map() }
    table.columns.set(r.column, r.type)
    if (r.isKey && !table.key.includes(r.column)) table.key.push(r.column)
    if (r.references) table.references.set(r.column, r.references)
    tables.set(r.table, table)
  }
  return tables
}

function compareSchemas(base: Map<string, Table>, candidate: Map<string, Table>): string[] {
  const out: string[] = []
  for (const name of new Set([...base.keys(), ...candidate.keys()])) {
    const [a, b] = [base.get(name), candidate.get(name)]
    if (!a) out.push(`table ${label(name)} added`)
    else if (!b) out.push(`table ${label(name)} removed`)
    else for (const column of new Set([...a.columns.keys(), ...b.columns.keys()])) {
      const [x, y] = [a.columns.get(column), b.columns.get(column)]
      if (x !== y) out.push(`column ${label(name)}.${column} ${!x ? 'added' : !y ? 'removed' : `changed from ${x} to ${y}`}`)
    }
  }
  return out
}

/** Tables that others refer to come first, so that new IDs are paired before they are used. */
function inOrder(tables: Map<string, Table>): string[] {
  const out = new Set<string>()
  const visiting = new Set<string>()
  const visit = (name: string) => {
    if (out.has(name) || visiting.has(name) || !tables.has(name)) return
    visiting.add(name)
    for (const parent of tables.get(name)?.references.values() ?? []) visit(parent)
    out.add(name)
  }
  for (const name of tables.keys()) visit(name)
  return [...out]
}

/** Rows that are not exactly the same on both sides. Equal ones never leave the database. */
async function changedRows(base: pg.Client, candidate: pg.Client, table: string, columns: string[]): Promise<[Row[], Row[]]> {
  const [schema, name] = [table.slice(0, table.indexOf('.')), table.slice(table.indexOf('.') + 1)]
  const rows = `(select to_jsonb(s)::text as row from (select ${columns.map(quote).join(', ')} from ${quote(schema)}.${quote(name)}) s) x`
  const count = async (db: pg.Client) => new Map((await db.query(`select md5(row) as hash, count(*)::int as n from ${rows} group by 1`)).rows.map(r => [r.hash as string, r.n as number]))
  const [a, b] = await Promise.all([count(base), count(candidate)])
  const read = async (db: pg.Client, mine: Map<string, number>, other: Map<string, number>) => {
    const extra = new Map([...mine].map(([hash, n]) => [hash, n - (other.get(hash) ?? 0)] as const).filter(([, n]) => n > 0))
    if (!extra.size) return []
    const found = await db.query(`select md5(row) as hash, row from ${rows} where md5(row) = any($1)`, [[...extra.keys()]])
    return found.rows.flatMap(({ hash, row }) => {
      const left = extra.get(hash) ?? 0
      extra.set(hash, left - 1)
      return left > 0 ? [JSON.parse(row) as Row] : []
    })
  }
  return Promise.all([read(base, a, b), read(candidate, b, a)])
}

export async function compareDatabases(base: { db: pg.Client; ids: IdMap }, candidate: { db: pg.Client; ids: IdMap }, isSecret: (column: string) => boolean = () => false): Promise<DatabaseComparison> {
  const [tables, others] = await Promise.all([readTables(base.db), readTables(candidate.db)])
  const out: DatabaseComparison = { differences: [], ignored: [], schemaChanges: compareSchemas(tables, others) }
  /** Random values that were created for the same row. */
  const pairs = new Map<string, string>()
  const taken = new Set<string>()

  for (const name of inOrder(tables)) {
    const table = tables.get(name) as Table
    const other = others.get(name)
    if (!other) continue
    const columns = [...table.columns.keys()].filter(c => other.columns.has(c)).sort()
    if (!columns.length) continue
    const [left, right] = await changedRows(base.db, candidate.db, name, columns)
    if (!left.length && !right.length) continue

    const sameValue = (found: Map<string, string> | null): SameValue => (a, b, field) => {
      if (!isOpaque(a) || !isOpaque(b)) return null
      const [x, y] = [base.ids.recordedToken(a), candidate.ids.recordedToken(b)]
      if (x !== undefined || y !== undefined) return x === y ? NEW : null
      if (pairs.has(a) || taken.has(b)) return pairs.get(a) === b ? NEW : null
      // Unknown values may only be paired where they are created, never where they refer to another row.
      if (!found || table.references.has(field)) return null
      found.set(a, b)
      return NEW
    }
    const pathOf = (row: Row) => `${label(name)}${table.key.length ? ` #${table.key.map(k => (isSecret(k) ? '(hidden)' : row[k])).join(',')}` : ''}`
    const accept = (a: Row, result: Comparison, found: Map<string, string>) => {
      for (const [x, y] of found) { pairs.set(x, y); taken.add(y) }
      out.ignored.push(...result.ignored)
      out.differences.push(...result.differences)
      waiting.delete(a)
    }
    const compare = (a: Row, b: Row) => {
      const found = new Map<string, string>()
      return { found, result: compareValues(a, b, pathOf(a), { differences: [], ignored: [] }, sameValue(found)) }
    }

    const waiting = new Set(left)
    const rest = new Set(right)
    // First by primary key, translated to the recorded IDs so that both sides use the same ones.
    if (table.key.length) {
      const keyOf = (row: Row, ids: IdMap) => JSON.stringify(table.key.map(k => { const v = row[k]; return typeof v === 'string' ? (ids.recordedToken(v) ?? v) : v }))
      const byKey = new Map(right.map(row => [keyOf(row, candidate.ids), row]))
      for (const a of left) {
        const b = byKey.get(keyOf(a, base.ids))
        if (!b) continue
        const { result, found } = compare(a, b)
        accept(a, result, found)
        rest.delete(b)
      }
    }
    // Then rows that only differ in values that are random by nature.
    for (const a of [...waiting].slice(0, 5000)) {
      for (const b of rest) {
        const { result, found } = compare(a, b)
        if (result.differences.length) continue
        accept(a, result, found)
        rest.delete(b)
        break
      }
    }
    for (const row of waiting) out.differences.push({ path: pathOf(row), kind: 'missing', base: row })
    for (const row of rest) out.differences.push({ path: pathOf(row), kind: 'added', candidate: row })
  }
  return out
}

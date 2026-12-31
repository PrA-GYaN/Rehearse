import type { Express } from 'express'
import type pg from 'pg'
import { currentAccount } from './accounts.ts'
import { refund } from './services.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/** Orders arrive three days later. A plain date, because no hour is promised. */
export function deliveryDate(ordered: Date): string {
  const d = new Date(ordered.getTime() + 3 * DAY_MS)
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()].map(n => String(n).padStart(2, '0')).join('-')
}

export function addOrderRoutes(app: Express, db: pg.Pool) {
  app.get('/orders', async (req, res) => {
    const account = await currentAccount(db, req)
    if (!account) return void res.status(401).json({ error: 'not logged in' })
    const { rows } = await db.query(
      `select o.*, r.amount_cents as refunded_cents from orders o left join refunds r on r.order_id = o.id
       where o.account_id = $1 order by o.id desc`, [account.id])
    res.json(rows)
  })

  app.get('/orders/:id', async (req, res) => {
    const account = await currentAccount(db, req)
    if (!account) return void res.status(401).json({ error: 'not logged in' })
    const { rows } = await db.query('select * from orders where id = $1 and account_id = $2', [req.params.id, account.id])
    if (!rows[0]) return void res.status(404).json({ error: 'order not found' })
    const items = await db.query(
      `select i.product_id, p.name, i.quantity, i.price_cents from order_items i join products p on p.id = i.product_id
       where i.order_id = $1 order by i.product_id`, [rows[0].id])
    res.json({ ...rows[0], delivery: deliveryDate(rows[0].created_at), items: items.rows })
  })

  app.post('/orders/:id/cancel', async (req, res) => {
    const account = await currentAccount(db, req)
    if (!account) return void res.status(401).json({ error: 'not logged in' })
    const { rows } = await db.query(
      `update orders set cancelled_at = now()
       where id = $1 and account_id = $2 and cancelled_at is null and created_at > now() - interval '14 days' returning *`,
      [req.params.id, account.id])
    const order = rows[0]
    if (!order) return void res.status(404).json({ error: 'no order to cancel' })
    await refund(order.reference, order.total_cents)
    await db.query('insert into refunds(order_id, amount_cents) values ($1, $2)', [order.id, order.total_cents])
    res.json(order)
  })

  app.get('/account/summary', async (req, res) => {
    const account = await currentAccount(db, req)
    if (!account) return void res.status(401).json({ error: 'not logged in' })
    const { rows } = await db.query(
      `select count(*)::int as orders, coalesce(sum(o.total_cents), 0)::int as spent_cents, max(o.created_at) as last_order_at
       from orders o where o.account_id = $1 and o.cancelled_at is null`, [account.id])
    res.json(rows[0])
  })
}

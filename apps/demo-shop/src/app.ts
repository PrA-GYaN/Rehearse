import { randomUUID } from 'node:crypto'
import express from 'express'
import type pg from 'pg'
import type { PgBoss } from 'pg-boss'
import { addAccountRoutes, currentAccount } from './accounts.ts'
import { queueReceipt } from './jobs.ts'
import { addOrderRoutes } from './orders.ts'
import { DISCOUNTS, total } from './pricing.ts'
import { charge } from './services.ts'

const CART_LINES = `
  select p.id as product_id, p.name, p.price_cents, i.quantity
  from cart_items i join products p on p.id = i.product_id
  where i.cart_id = $1 order by p.id`

const PAGE_SIZE = 3

export function createApp(db: pg.Pool, boss: PgBoss | null = null) {
  const app = express()
  app.use(express.json())
  addAccountRoutes(app, db)
  addOrderRoutes(app, db)

  app.get('/products', async (req, res) => {
    const page = Number(req.query.page)
    if (page) {
      const order = req.query.sort === 'price' ? 'price_cents, id' : 'id'
      const { rows } = await db.query(`select id, name, price_cents from products order by ${order} limit $1 offset $2`, [PAGE_SIZE, (page - 1) * PAGE_SIZE])
      const { total } = (await db.query('select count(*)::int as total from products')).rows[0]
      return void res.json({ page, items: rows, has_more: (page - 1) * PAGE_SIZE + rows.length < total })
    }
    res.json((await db.query('select id, name, price_cents from products order by id')).rows)
  })

  app.get('/products/:id', async (req, res) => {
    const { rows } = await db.query('select id, name, price_cents from products where id = $1', [req.params.id])
    if (!rows[0]) return void res.status(404).json({ error: 'product not found' })
    res.json(rows[0])
  })

  app.post('/carts', async (req, res) => {
    const account = await currentAccount(db, req)
    const { rows } = await db.query('insert into carts(account_id) values ($1) returning id, created_at', [account?.id ?? null])
    res.status(201).json(rows[0])
  })

  app.post('/carts/:id/items', async (req, res) => {
    const { productId, quantity } = req.body ?? {}
    if (!Number.isInteger(quantity) || quantity < 1) return void res.status(400).json({ error: 'invalid quantity' })
    await db.query(
      `insert into cart_items(cart_id, product_id, quantity) values ($1, $2, $3)
       on conflict (cart_id, product_id) do update set quantity = cart_items.quantity + excluded.quantity`,
      [req.params.id, productId, quantity],
    )
    res.status(201).json((await db.query(CART_LINES, [req.params.id])).rows)
  })

  app.get('/carts/:id', async (req, res) => {
    const { rows } = await db.query(CART_LINES, [req.params.id])
    res.json({ items: rows, total_cents: total(rows, 0) })
  })

  app.post('/carts/:id/checkout', async (req, res) => {
    const code: string | undefined = req.body?.discountCode
    const account = await currentAccount(db, req)
    const client = await db.connect()
    try {
      await client.query('begin')
      const { rows } = await client.query(CART_LINES, [req.params.id])
      if (!rows.length) {
        await client.query('rollback')
        return void res.status(409).json({ error: 'cart is empty' })
      }
      const order = await client.query(
        'insert into orders(cart_id, account_id, reference, total_cents, discount_code) values ($1, $2, $3, $4, $5) returning *',
        [req.params.id, account?.id ?? null, randomUUID(), total(rows, DISCOUNTS[code ?? ''] ?? 0), code ?? null],
      )
      const { id, reference, total_cents } = order.rows[0]
      await client.query(
        'insert into order_items(order_id, product_id, quantity, price_cents) select $1, i.product_id, i.quantity, p.price_cents from cart_items i join products p on p.id = i.product_id where i.cart_id = $2',
        [id, req.params.id],
      )
      await client.query('delete from cart_items where cart_id = $1', [req.params.id])
      const chargeId = await charge(reference, total_cents)
      if (chargeId) await client.query('insert into payments(order_id, charge_id, amount_cents) values ($1, $2, $3)', [id, chargeId, total_cents])
      await client.query('commit')
      if (account && boss) await queueReceipt(boss, id)
      res.status(201).json(order.rows[0])
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  })

  return app
}

import express from 'express'
import type pg from 'pg'
import { DISCOUNTS, total } from './pricing.ts'

const CART_LINES = `
  select p.id as product_id, p.name, p.price_cents, i.quantity
  from cart_items i join products p on p.id = i.product_id
  where i.cart_id = $1 order by p.id`

export function createApp(db: pg.Pool) {
  const app = express()
  app.use(express.json())

  app.get('/products', async (_req, res) => {
    res.json((await db.query('select id, name, price_cents from products order by id')).rows)
  })

  app.get('/products/:id', async (req, res) => {
    const { rows } = await db.query('select id, name, price_cents from products where id = $1', [req.params.id])
    if (!rows[0]) return void res.status(404).json({ error: 'product not found' })
    res.json(rows[0])
  })

  app.post('/carts', async (_req, res) => {
    const { rows } = await db.query('insert into carts default values returning id, created_at')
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
    const client = await db.connect()
    try {
      await client.query('begin')
      const { rows } = await client.query(CART_LINES, [req.params.id])
      if (!rows.length) {
        await client.query('rollback')
        return void res.status(409).json({ error: 'cart is empty' })
      }
      const order = await client.query(
        'insert into orders(cart_id, total_cents, discount_code) values ($1, $2, $3) returning *',
        [req.params.id, total(rows, DISCOUNTS[code ?? ''] ?? 0), code ?? null],
      )
      await client.query('delete from cart_items where cart_id = $1', [req.params.id])
      await client.query('commit')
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

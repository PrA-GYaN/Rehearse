import type pg from 'pg'
import { PgBoss } from 'pg-boss'
import { sendMail } from './services.ts'

const RECEIPT = 'receipt'

/** Starts the background worker. Without a mail service there is nothing to send, so there are no jobs. */
export async function startJobs(db: pg.Pool): Promise<PgBoss | null> {
  if (!process.env.MAIL_URL) return null
  const boss = new PgBoss(process.env.DATABASE_URL as string)
  boss.on('error', console.error)
  await boss.start()
  await boss.createQueue(RECEIPT)
  await boss.work<{ orderId: number }>(RECEIPT, async ([job]) => {
    if (job) await sendReceipt(db, job.data.orderId)
  })
  return boss
}

export const queueReceipt = (boss: PgBoss, orderId: number) => boss.send(RECEIPT, { orderId })

async function sendReceipt(db: pg.Pool, orderId: number) {
  const { rows } = await db.query(
    'select o.id, o.reference, o.total_cents, a.email from orders o join accounts a on a.id = o.account_id where o.id = $1', [orderId])
  const order = rows[0]
  if (!order) return
  await sendMail({ to: order.email, subject: `Receipt for order ${order.reference}`, text: `Total: ${(order.total_cents / 100).toFixed(2)}` })
  await db.query('insert into receipts(order_id) values ($1)', [order.id])
}

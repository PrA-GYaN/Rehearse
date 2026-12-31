/** Outside services. Each one is switched off when its address is not set. */
import http from 'node:http'

/** Takes the money and returns the provider's ID, or null when online payment is off. */
export async function charge(reference: string, amountCents: number): Promise<string | null> {
  if (!process.env.PAYMENTS_URL) return null
  const res = await fetch(`${process.env.PAYMENTS_URL}/charges`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': reference },
    body: JSON.stringify({ reference, amount_cents: amountCents }),
  })
  if (!res.ok) throw new Error(`payment failed with status ${res.status}`)
  return ((await res.json()) as { id: string }).id
}

/** Gives the money of an order back. */
export async function refund(reference: string, amountCents: number): Promise<void> {
  if (!process.env.PAYMENTS_URL) return
  const res = await fetch(`${process.env.PAYMENTS_URL}/refunds`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `refund ${reference}` },
    body: JSON.stringify({ reference, amount_cents: amountCents }),
  })
  if (!res.ok) throw new Error(`refund failed with status ${res.status}`)
}

export function sendMail(mail: { to: string; subject: string; text: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    http.request(`${process.env.MAIL_URL}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
      res.resume().once('end', () => (res.statusCode === 202 ? resolve() : reject(new Error(`mail failed with status ${res.statusCode}`))))
    }).once('error', reject).end(JSON.stringify(mail))
  })
}

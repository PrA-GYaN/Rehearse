/** 10 shoppers, 5 requests each. Fixed data, so a test can work out which totals should change. */
const PRICES: Record<number, number> = { 1: 1000, 2: 2000, 3: 199, 4: 1295, 5: 4999, 6: 75, 7: 1149, 8: 1805 }
const SHOPPERS: { items: [product: number, quantity: number][]; code?: 'SAVE10' | 'SAVE15' }[] = [
  { items: [[1, 1], [2, 1]], code: 'SAVE10' }, // round prices, like a typical unit test
  { items: [[3, 1], [4, 1]], code: 'SAVE10' },
  { items: [[3, 3], [6, 2]], code: 'SAVE15' },
  { items: [[5, 1], [8, 1]] },
  { items: [[1, 2], [2, 2]], code: 'SAVE15' },
  { items: [[4, 3], [8, 1]], code: 'SAVE10' },
  { items: [[7, 1], [1, 1]], code: 'SAVE10' },
  { items: [[6, 5], [7, 2]], code: 'SAVE15' },
  { items: [[2, 1], [5, 2]] },
  { items: [[4, 1], [6, 1]], code: 'SAVE10' },
]

const PERCENT = { SAVE10: 10, SAVE15: 15 }

/** Request numbers whose total differs when rounding once instead of per item. */
export const expectedRoundingChanges = SHOPPERS.flatMap(({ items, code }, i) => {
  const keep = 100 - (code ? PERCENT[code] : 0)
  const perItem = items.reduce((s, [p, q]) => s + Math.round(((PRICES[p] ?? 0) * keep) / 100) * q, 0)
  const once = Math.round((items.reduce((s, [p, q]) => s + (PRICES[p] ?? 0) * q, 0) * keep) / 100)
  return perItem === once ? [] : [i * 5 + 5]
})

async function call(url: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  if (!res.ok) throw new Error(`${method} ${url} returned ${res.status}: ${await res.text()}`)
  return res.json()
}

export async function sendSmokeTraffic(url: string, rounds = 1): Promise<number> {
  let sent = 0
  for (let round = 0; round < rounds; round++) {
    for (const { items, code } of SHOPPERS) {
      await call(`${url}/products`)
      const cart = await call(`${url}/carts`, 'POST')
      for (const [productId, quantity] of items) await call(`${url}/carts/${cart.id}/items`, 'POST', { productId, quantity })
      await call(`${url}/carts/${cart.id}/checkout`, 'POST', code ? { discountCode: code } : {})
      sent += 5
    }
  }
  return sent
}

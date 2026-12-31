/** Realistic visitors: they sign up, log in, browse, buy, look at past orders and log out, several at a time. */

/** Small seeded generator, so every run makes the same choices. */
function choices(seed: number) {
  let s = seed * 2654435761
  const next = () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  return { chance: (p: number) => next() < p, int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)) }
}

class Visitor {
  sent = 0
  cookie = ''
  readonly url: string
  constructor(url: string) { this.url = url }

  async call(expected: number, method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(this.url + path, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
    })
    this.sent++
    for (const line of res.headers.getSetCookie()) this.cookie = line.startsWith('sid=;') ? '' : (line.split(';')[0] as string)
    const text = await res.text()
    if (res.status !== expected) throw new Error(`${method} ${path} returned ${res.status} instead of ${expected}: ${text}`)
    return text ? JSON.parse(text) : null
  }
}

async function visit(url: string, n: number): Promise<number> {
  const { chance, int } = choices(n)
  const v = new Visitor(url)
  const guest = chance(0.2)
  const login = { email: `shopper${n}@example.com`, password: `made-up-password-${n}` }
  await v.call(200, 'GET', '/products')
  if (!guest) {
    await v.call(201, 'POST', '/accounts', { ...login, name: `Shopper ${n}` })
    if (chance(0.15)) await v.call(409, 'POST', '/accounts', { ...login, name: 'Again' })
    if (chance(0.25)) await v.call(401, 'POST', '/login', { ...login, password: 'mistyped' })
    await v.call(200, 'POST', '/login', login)
    await v.call(200, 'GET', '/me')
  }
  for (let purchase = 0; purchase < (guest ? 1 : int(1, 2)); purchase++) {
    const cart = await v.call(201, 'POST', '/carts')
    for (let i = int(1, 4); i > 0; i--) {
      const productId = int(1, 8)
      if (chance(0.5)) await v.call(200, 'GET', `/products/${productId}`)
      await v.call(201, 'POST', `/carts/${cart.id}/items`, { productId, quantity: int(1, 3) })
    }
    await v.call(200, 'GET', `/carts/${cart.id}`)
    if (chance(0.1)) continue // leaves without buying
    const discountCode = [undefined, 'SAVE10', 'SAVE15'][int(0, 2)]
    const order = await v.call(201, 'POST', `/carts/${cart.id}/checkout`, { discountCode })
    if (!guest) await v.call(200, 'GET', `/orders/${order.id}`)
  }
  if (!guest) {
    await v.call(200, 'GET', '/orders')
    if (chance(0.5)) {
      await v.call(204, 'POST', '/logout')
      await v.call(401, 'GET', '/orders')
    }
  }
  return v.sent
}

/** Returns the number of requests sent. Use another `first` to add visitors to the same shop. The same visitor always does the same things. */
export async function sendShopperTraffic(url: string, { visitors, atOnce, first = 1 }: { visitors: number; atOnce: number; first?: number }): Promise<number> {
  let next = first, sent = 0
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (next < first + visitors) {
      const requests = await visit(url, next++)
      sent += requests
    }
  }))
  return sent
}

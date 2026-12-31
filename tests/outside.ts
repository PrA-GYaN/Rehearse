import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

/** A payment provider and a mail service. It counts connections, so a test can prove that none were made. */
export async function startOutside() {
  const calls: { path: string; body: any }[] = []
  let connections = 0
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || 'null')
    calls.push({ path: req.url ?? '', body })
    if (req.url === '/charges') {
      res.writeHead(201, { 'content-type': 'application/json' })
      return void res.end(JSON.stringify({ id: `ch_${randomBytes(12).toString('hex')}`, reference: body.reference, status: 'paid' }))
    }
    res.writeHead(202).end()
  }).on('connection', () => { connections++ })
  await new Promise<void>(r => server.listen(0, '0.0.0.0', r))
  const { port } = server.address() as AddressInfo
  return {
    port, calls, get connections() { return connections },
    env: { PAYMENTS_URL: `http://127.0.0.1:${port}`, MAIL_URL: `http://127.0.0.1:${port}` },
    close: () => { server.closeAllConnections(); server.close() },
  }
}

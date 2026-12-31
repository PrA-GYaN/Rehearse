/** Serves saved rehearsals to the report. It only reads, and can't start a rehearsal. */
import type { Results } from '@rehearse/results'
import Fastify from 'fastify'
import { z } from 'zod'

const id = z.coerce.number().int().positive()
const paging = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) })
const search = z.string().trim().max(200).optional()
const rehearsalId = z.object({ id })
const findingsQuery = paging.extend({ kind: z.enum(['different-data', 'different-query', 'missing-or-extra', 'different-result', 'unknown']).optional(), search })
const requestsQuery = paging.extend({
  changed: z.enum(['true', 'false']).transform(v => v === 'true').optional(), finding: id.optional(), route: z.string().max(500).optional(), search,
})

class NotFound extends Error {}
const found = <T>(value: T | null, what: string): T => {
  if (value === null) throw new NotFound(`${what} not found`)
  return value
}

export function createApi(results: Results) {
  const app = Fastify()

  // Another website could point its own name at this computer and read the report through the browser.
  app.addHook('onRequest', async (request, reply) => {
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(request.headers.host ?? '')) return reply.code(403).send({ error: 'only available on this computer' })
  })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') })
    if (error instanceof NotFound) return reply.code(404).send({ error: error.message })
    const status = (error as { statusCode?: number }).statusCode ?? 500
    if (status >= 500) console.error(error)
    return reply.code(status).send({ error: status >= 500 ? 'something went wrong while reading the results' : (error as Error).message })
  })
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not found' }))

  const rehearsal = (params: unknown) => found(results.rehearsal(rehearsalId.parse(params).id), 'rehearsal')
  app.get('/rehearsals', async r => results.rehearsals(paging.parse(r.query)))
  app.get('/rehearsals/:id', async r => rehearsal(r.params))
  app.get('/rehearsals/:id/findings', async r => results.findings(rehearsal(r.params).id, findingsQuery.parse(r.query)))
  app.get('/rehearsals/:id/requests', async r => results.requests(rehearsal(r.params).id, requestsQuery.parse(r.query)))
  app.get('/rehearsals/:id/requests/:no', async r => {
    const { no } = z.object({ no: id }).parse(r.params)
    const row = found(results.request(rehearsal(r.params).id, no), 'request')
    return { ...row, cause: row.findingId === null ? null : (results.finding(row.findingId)?.cause ?? null) }
  })
  app.get('/rehearsals/:id/database', async r => results.databaseDifferences(rehearsal(r.params).id, paging.parse(r.query)))
  app.get('/rehearsals/:id/ignored', async r => ({ items: results.ignored(rehearsal(r.params).id) }))
  app.get('/findings/:id', async r => found(results.finding(rehearsalId.parse(r.params).id), 'finding'))
  app.get('/findings/:id/differences', async r => {
    const finding = found(results.finding(rehearsalId.parse(r.params).id), 'finding')
    return results.findingDifferences(finding.id, paging.parse(r.query))
  })
  return app
}

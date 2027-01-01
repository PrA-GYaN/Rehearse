/** The part of GitHub that comments need, for a pull request with number 7. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

export interface SavedComment { id: number; body: string; user: { login: string; type: string } }

/** With a `login`, the token belongs to a person. Without one, to a workflow. */
export async function startGitHub({ login, readOnly = false, comments = [] }: { login?: string; readOnly?: boolean; comments?: SavedComment[] } = {}) {
  const requests: { method: string; url: string; authorization: string | undefined }[] = []
  const server = http.createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const url = new URL(req.url as string, 'http://github')
    requests.push({ method: req.method as string, url: req.url as string, authorization: req.headers.authorization })
    const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
    if (url.pathname === '/user') return login ? answer(200, { login }) : answer(403, {})
    if (req.method === 'GET') {
      const [page, size] = [Number(url.searchParams.get('page')), Number(url.searchParams.get('per_page'))]
      return answer(200, comments.slice((page - 1) * size, page * size))
    }
    if (readOnly) return answer(403, {})
    const { body } = JSON.parse(text)
    if (req.method === 'POST' && url.pathname === '/repos/me/shop/issues/7/comments') {
      comments.push({ id: 1000 + comments.length, body, user: login ? { login, type: 'User' } : { login: 'github-actions[bot]', type: 'Bot' } })
      return answer(201, comments.at(-1))
    }
    const old = comments.find(c => url.pathname === `/repos/me/shop/issues/comments/${c.id}`)
    if (req.method !== 'PATCH' || !old) return answer(404, {})
    old.body = body
    answer(200, old)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(path.join(tmpdir(), 'rehearse-github-'))
  const event = path.join(dir, 'event.json')
  writeFileSync(event, JSON.stringify({ pull_request: { number: 7, head: { sha: 'abcdef1234567' } } }))
  return {
    comments, requests, dir,
    env: {
      GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: 'me/shop', GITHUB_TOKEN: 'made-up-github-token', GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://github.example',
      GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md'),
    },
    close() { server.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

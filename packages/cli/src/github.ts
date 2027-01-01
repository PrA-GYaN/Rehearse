/** Keeps one comment per recording on a pull request, from a GitHub Actions run. */
import { appendFileSync, readFileSync } from 'node:fs'

export interface PullRequest { repository: string; number: number; commit: string | undefined; token: string; api: string; log: string | undefined }

/** Checked before the rehearsal starts, so a missing setting doesn't cost a whole run. Null when this run is not for a pull request. */
export function findPullRequest(env: NodeJS.ProcessEnv): PullRequest | null {
  const { GITHUB_EVENT_PATH: file, GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, GITHUB_RUN_ID: run } = env
  if (!file || !repository) throw new Error('--comment only works in GitHub Actions')
  const pr = (JSON.parse(readFileSync(file, 'utf8')) as { pull_request?: { number: number; head?: { sha?: string } } }).pull_request
  if (!pr) return null
  if (!token) throw new Error('--comment needs GITHUB_TOKEN. Pass `github.token` to this step under that name')
  delete env.GITHUB_TOKEN // the code that is replayed comes from the pull request, and must not get it
  return {
    repository, token, number: pr.number, commit: pr.head?.sha, api: env.GITHUB_API_URL ?? 'https://api.github.com',
    log: run && `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${repository}/actions/runs/${run}`,
  }
}

/** Also on the page of the run, which still works when the token can't write comments. */
export function addToRunPage(env: NodeJS.ProcessEnv, text: string) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`)
}

interface Comment { id: number; body?: string; user: { login: string; type: string } | null }
const PER_PAGE = 100

/** Replaces the comment of an earlier push, or adds the first one. */
export async function postComment(pr: PullRequest, recording: string, text: string): Promise<'added' | 'updated'> {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(pr.api + path, {
      method, signal: AbortSignal.timeout(30_000), ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: `Bearer ${pr.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'rehearse', ...(body ? { 'content-type': 'application/json' } : {}) },
    })
    if (res.ok) return await res.json() as unknown
    await res.body?.cancel()
    throw Object.assign(new Error(`GitHub answered ${res.status} to ${method} ${path}${res.status === 403 && method !== 'GET' ? '. The job needs `permissions: { pull-requests: write }`, which pull requests from forks never get' : ''}`), { status: res.status })
  }
  // The token of a workflow belongs to a bot and can't ask who it is.
  const me = await call('GET', '/user').then(u => (u as { login: string }).login, error => { if ([401, 403, 404].includes(error.status)) return null; throw error })
  const marker = `<!-- rehearse: ${recording} -->`
  // Anyone can copy the marker, so a comment by someone else is never replaced.
  const mine = (c: Comment) => c.body?.startsWith(marker) && (me ? c.user?.login === me : c.user?.type === 'Bot')
  const comments = `/repos/${pr.repository}/issues/${pr.number}/comments`
  const body = `${marker}\n${text}`
  for (let page = 1; ; page++) {
    const found = await call('GET', `${comments}?per_page=${PER_PAGE}&page=${page}`) as Comment[]
    const old = found.find(mine)
    if (old) {
      await call('PATCH', `/repos/${pr.repository}/issues/comments/${old.id}`, { body })
      return 'updated'
    }
    if (found.length < PER_PAGE) break
  }
  await call('POST', comments, { body })
  return 'added'
}

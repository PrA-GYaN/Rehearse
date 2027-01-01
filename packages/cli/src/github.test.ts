import { readFileSync, writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { type SavedComment, startGitHub } from '../../../tests/github.ts'
import { addToRunPage, findPullRequest, type PullRequest, postComment } from './github.ts'

let github: Awaited<ReturnType<typeof startGitHub>>
afterEach(() => github.close())
const start = async (options?: Parameters<typeof startGitHub>[0]) => { github = await startGitHub(options); return findPullRequest({ ...github.env }) as PullRequest }
const bot = { login: 'github-actions[bot]', type: 'Bot' }
const other = (id: number, body = 'looks good'): SavedComment => ({ id, body, user: { login: 'someone', type: 'User' } })

describe('comments', () => {
  it('adds one comment, and updates it after the next push', async () => {
    const pr = await start()
    expect(await postComment(pr, 'checkout', 'first')).toBe('added')
    expect(await postComment(pr, 'checkout', 'second')).toBe('updated')
    expect(github.comments.map(c => c.body)).toEqual(['<!-- rehearse: checkout -->\nsecond'])
    expect(github.requests.every(r => r.authorization === 'Bearer made-up-github-token')).toBe(true)
  })
  it('keeps one comment for each recording', async () => {
    const pr = await start()
    await postComment(pr, 'checkout', 'a')
    await postComment(pr, 'checkout-2', 'b')
    expect(github.comments).toHaveLength(2)
  })
  it('finds its comment on a later page', async () => {
    const pr = await start({ comments: [...Array.from({ length: 130 }, (_, i) => other(i + 1)), { id: 500, body: '<!-- rehearse: checkout -->\nold', user: bot }] })
    expect(await postComment(pr, 'checkout', 'new')).toBe('updated')
    expect(github.comments).toHaveLength(131)
  })
  it('never replaces a comment by someone else, also with a copied marker', async () => {
    for (const login of [undefined, 'owner']) {
      const copied = other(1, '<!-- rehearse: checkout -->\nmine')
      const pr = await start({ ...(login ? { login } : {}), comments: [copied] })
      expect(await postComment(pr, 'checkout', 'a')).toBe('added')
      expect(await postComment(pr, 'checkout', 'b')).toBe('updated')
      expect(copied.body).toBe('<!-- rehearse: checkout -->\nmine')
      if (!login) github.close()
    }
  })
  it('explains a token that may not comment', async () => {
    const pr = await start({ readOnly: true })
    await expect(postComment(pr, 'checkout', 'a')).rejects.toThrow('pull-requests: write')
  })
})

describe('the workflow', () => {
  it('takes the pull request from the run, and the token away from the replayed code', async () => {
    await start()
    const env: NodeJS.ProcessEnv = { ...github.env }
    expect(findPullRequest(env)).toMatchObject({ number: 7, commit: 'abcdef1234567', log: 'https://github.example/me/shop/actions/runs/42' })
    expect(env.GITHUB_TOKEN).toBeUndefined()
    addToRunPage(env, 'text')
    expect(readFileSync(github.env.GITHUB_STEP_SUMMARY, 'utf8')).toBe('text\n')
  })
  it('says what is missing', async () => {
    await start()
    expect(() => findPullRequest({})).toThrow('only works in GitHub Actions')
    expect(() => findPullRequest({ ...github.env, GITHUB_TOKEN: '' })).toThrow('needs GITHUB_TOKEN')
    writeFileSync(github.env.GITHUB_EVENT_PATH, '{"ref":"refs/heads/main"}')
    expect(findPullRequest({ ...github.env })).toBeNull()
  })
})

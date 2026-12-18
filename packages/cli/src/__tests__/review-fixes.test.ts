import { describe, it, expect, vi, beforeEach } from 'vitest'

const compareCommits = vi.fn()
const createRelease = vi.fn()
const list = vi.fn()

vi.mock('@octokit/rest', () => ({
  Octokit: vi.fn().mockImplementation(() => ({
    rest: { repos: { compareCommits, createRelease }, pulls: { list } },
    paginate: { iterator: () => (async function* () { yield { data: list() } })() },
  })),
}))

vi.mock('../lib/config.js', () => ({
  getGitHubToken: () => 'token',
  getActiveProvider: () => 'anthropic',
  getActiveAIKey: () => 'key',
}))

const create = vi.fn()
vi.mock('@anthropic-ai/sdk', () => ({
  default: Object.assign(vi.fn(() => ({ messages: { create } })), { AuthenticationError: class extends Error {} }),
}))

import { fetchPullRequests, publishGitHubRelease } from '../lib/github.js'
import { analyzePullRequests, parseResponse } from '../lib/ai.js'
import { prefilterPRs } from '../lib/prefilter.js'
import { parseGitHubRemote } from '../lib/git.js'

const repo = { owner: 'o', name: 'r' }
const pr = (title: string, extra = {}) => ({
  number: 1, title, body: null, labels: [] as string[], author: 'alice',
  merged_at: '2026-01-02T00:00:00Z', url: '', linked_issues: [], ...extra,
})

beforeEach(() => vi.clearAllMocks())

describe('parseGitHubRemote', () => {
  it.each([
    ['git@github.com:vercel/next.js.git', 'next.js'],
    ['https://github.com/a/my.site', 'my.site'],
    ['https://github.com/a/repo.git/', 'repo'],
    ['git@p-github.com:a/repo.git', 'repo'],
  ])('%s', (url, name) => expect(parseGitHubRemote(url)?.name).toBe(name))

  it('rejects other hosts', () => expect(parseGitHubRemote('git@gitlab.com:a/b.git')).toBeNull())
})

describe('prefilterPRs', () => {
  it.each(['perf: faster dashboard', 'Add Renovate integration', 'Update package detail page', 'Bump default timeout', 'refactor(api)!: drop v1'])(
    'sends "%s" to the AI', title => expect(prefilterPRs([pr(title)]).toAnalyze).toHaveLength(1))

  it.each(['Bump lodash from 1.0.0 to 2.0.0', 'Update dependencies', 'fix(deps): update react', '[Snyk] Security upgrade x'])(
    'hides "%s"', title => expect(prefilterPRs([pr(title)]).prefiltered).toHaveLength(1))

  it('hides bot authors', () => expect(prefilterPRs([pr('Update react', { author: 'renovate[bot]' })]).prefiltered).toHaveLength(1))
})

describe('parseResponse', () => {
  it('ignores prose around the array', () => {
    expect(parseResponse('Here you go:\n```json\n[{"rewritten_title":"A","category":"feature"}]\n```')).toHaveLength(1)
  })

  it('keeps unknown categories visible and never hides breaking changes', () => {
    const [a, b] = parseResponse('[{"rewritten_title":"A","category":"perf"},{"rewritten_title":"B","category":"breaking","visible":false}]')
    expect(a).toMatchObject({ category: 'improvement', visible: true })
    expect(b?.visible).toBe(true)
  })

  it.each(['nope', '{"a":1}', '[{}]'])('throws a readable error for %s', raw =>
    expect(() => parseResponse(raw)).toThrow(/AI response/))
})

describe('Anthropic response handling', () => {
  it('reads the text block even when a thinking block comes first', async () => {
    create.mockResolvedValue({ content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '[{"rewritten_title":"A","category":"feature"}]' }] })
    const { changes } = await analyzePullRequests([pr('Add search')])
    expect(changes[0]?.rewritten_title).toBe('A')
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-sonnet-5-5' }))
  })

  it('reports a truncated response', async () => {
    create.mockResolvedValue({ stop_reason: 'max_tokens', content: [] })
    await expect(analyzePullRequests([pr('Add search')])).rejects.toThrow(/cut off/)
  })
})

describe('fetchPullRequests', () => {
  it('reads every page of the tag comparison', async () => {
    const commits = Array.from({ length: 300 }, (_, i) => ({ sha: `s${i}`, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }))
    compareCommits.mockImplementation(({ page }) => ({ data: { total_commits: 300, commits: commits.slice((page - 1) * 100, page * 100) } }))
    list.mockReturnValue([{ number: 7, title: 't', body: null, labels: [], user: null, merged_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', merge_commit_sha: 's299', html_url: '' }])

    const prs = await fetchPullRequests(repo, 'v1', 'v2')

    expect(compareCommits).toHaveBeenCalledTimes(3)
    expect(prs.map(p => p.number)).toEqual([7])
  })
})

describe('publishGitHubRelease errors', () => {
  it.each([
    ['Resource not accessible by integration', /write access/],
    ['API rate limit exceeded', /rate limit/],
  ])('403 "%s"', async (message, expected) => {
    createRelease.mockRejectedValue(Object.assign(new Error(message), { status: 403 }))
    await expect(publishGitHubRelease(repo, 'v1', 'body')).rejects.toThrow(expected)
  })
})

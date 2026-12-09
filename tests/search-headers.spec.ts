/**
 * Search request header composition.
 *
 * Defect this guards: the CLI spread `authorization: Bearer <github token>`
 * onto every engine's headers. `client.ts` lowercases names before the wire,
 * so the spread replaced the credential of every Bearer engine (Tavily,
 * DeepSeek Search API) AND sent the GitHub token to that third-party host.
 * The token belongs to `github` alone; these tests pin that scope and the
 * remaining precedence order.
 */
import { describe, expect, it } from 'vitest'
import { composeSearchHeaders } from '../src/search-headers.ts'

describe('composeSearchHeaders', () => {
  it('adds the GitHub token for the github engine', () => {
    const headers = composeSearchHeaders({
      engineId: 'github',
      defaultHeaders: { Accept: 'application/json' },
      authHeaders: {},
      githubToken: 'ghp_secret',
    })
    expect(headers).toEqual({
      Accept: 'application/json',
      authorization: 'Bearer ghp_secret',
    })
  })

  it('never sends the GitHub token to another engine', () => {
    for (const engineId of ['tavily', 'deepseek-api', 'brave', 'bing']) {
      const headers = composeSearchHeaders({
        engineId,
        defaultHeaders: { Accept: 'application/json' },
        authHeaders: { Authorization: 'Bearer engine-key' },
        githubToken: 'ghp_secret',
      })
      // The engine's own Authorization survives…
      expect(headers.Authorization).toBe('Bearer engine-key')
      // …and the GitHub token is absent in every spelling.
      expect(headers.authorization).toBeUndefined()
      expect(JSON.stringify(headers)).not.toContain('ghp_secret')
    }
  })

  it('emits no authorization at all when neither the engine nor GitHub has one', () => {
    const headers = composeSearchHeaders({
      engineId: 'bing',
      defaultHeaders: { Accept: 'text/html' },
      authHeaders: {},
      githubToken: '',
    })
    expect(headers).toEqual({ Accept: 'text/html' })
  })

  it('lets the engine credential override its default headers', () => {
    const headers = composeSearchHeaders({
      engineId: 'deepseek-api',
      defaultHeaders: { Accept: 'application/json', Authorization: 'stale' },
      authHeaders: { Authorization: 'Bearer fresh' },
      githubToken: '',
    })
    expect(headers.Authorization).toBe('Bearer fresh')
  })

  it('lets caller headers win last', () => {
    const headers = composeSearchHeaders({
      engineId: 'deepseek-api',
      defaultHeaders: { Accept: 'application/json' },
      authHeaders: { Authorization: 'Bearer engine-key' },
      githubToken: '',
      callerHeaders: { Authorization: 'Bearer caller-key', 'user-agent': 'UA' },
    })
    expect(headers.Authorization).toBe('Bearer caller-key')
    expect(headers['user-agent']).toBe('UA')
  })
})

/**
 * Search request header composition — one place, one precedence order.
 *
 * Defect this guards: the CLI used to spread `authorization: Bearer <github
 * token>` onto EVERY engine's headers. `client.ts` lowercases every header
 * name before the request, so that spread did not merely collide with another
 * `Authorization` — it replaced the credential of every Bearer engine
 * (Tavily, DeepSeek Search API). The result was two defects in one line: the
 * engine could never authenticate while a GitHub token was configured, and
 * the user's GitHub token was sent to a third-party search host.
 *
 * The GitHub token therefore belongs to the `github` engine alone. Caller
 * headers (`--headers`, a future per-call override) still win last, and an
 * engine's own `auth` header beats both its defaults and the GitHub fallback.
 */

export interface SearchHeaderInput {
  readonly engineId: string
  readonly defaultHeaders: Readonly<Record<string, string>>
  /** `authFor(engine, key).headers` — the engine's own credential. */
  readonly authHeaders: Readonly<Record<string, string>>
  /** `config.githubToken`; only applied when `engineId === 'github'`. */
  readonly githubToken: string
  /** Per-call overrides; the highest-precedence layer. */
  readonly callerHeaders?: Readonly<Record<string, string>>
}

export function composeSearchHeaders(input: SearchHeaderInput): Record<string, string> {
  const github = input.engineId === 'github' && input.githubToken !== ''
    ? { authorization: `Bearer ${input.githubToken}` }
    : {}
  return {
    ...input.defaultHeaders,
    ...input.authHeaders,
    ...github,
    ...(input.callerHeaders ?? {}),
  }
}

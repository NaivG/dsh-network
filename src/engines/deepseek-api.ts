/**
 * DeepseekApiSearchEngine — DeepSeek's hosted Search API.
 *
 * Endpoint: `POST https://api.deepseek.com/v1/tools/search` with a JSON body.
 * Auth: `Authorization: Bearer <DeepSeek API Key>` — the key never rides in
 * the URL.
 *
 * Verified against the official docs (2026-12,
 * https://api-docs.deepseek.com/zh-cn/guides/search/):
 *   - Body: `query` (required, 1-128 Unicode chars), `count` (1-50, default
 *     10), `ori_question` (optional, 1-128 chars), `localization` (optional,
 *     a caller IP used to prefer localized results), `need_content` (optional,
 *     default false — `content` is then always an empty string). Unknown
 *     fields are ignored.
 *   - Search operators (`site:`, `-site:`, `-word`, `-"phrase"`, `"phrase"`,
 *     `lang:`, `after:`, `before:`) are passed through inside `query`; this
 *     engine adds no syntax of its own.
 *   - Success body: `{ results: [ { rerank_score, title, url, snippet,
 *     summary, content, site_name, site_icon, date, authority } ] }`.
 *     `snippet` is the short (100-200 char) frontend excerpt, `summary` the
 *     long (600-800 char) excerpt meant for a model to read, and `date` an
 *     RFC 3339 UTC timestamp. A zero-hit query is NOT an error: 200 with an
 *     empty `results` array (results are only billed when non-empty).
 *   - Errors use the OpenAI-compatible shape
 *     `{ error: { message, type, param: null, code } }`; 401 is a bad/missing
 *     key, 402 an empty balance, 429 the per-account QPS cap (100 for Search),
 *     and 408/5xx are the "wait and retry" bucket.
 *
 * BILLING: ¥5 per 1,000 successful requests (≈ ¥0.005 each), charged per
 * request rather than per result. That is why this engine is registered LAST
 * and never added to the default chain: a fresh install must not touch
 * api.deepseek.com. With no key the CLI sends NO request at all — this engine
 * has no keyless tier (unlike Tavily), so `auth.optional` stays unset.
 *
 * Relationship to `deepseek-official`: that id is the DSH-native provider
 * (account-scoped, host-only, runs an auxiliary model request). This one is
 * the standalone, keyed HTTP API a CLI or a non-DSH caller can use. The two
 * are deliberately separate ids so a chain can carry either or both.
 */
import {
  type EngineAuth,
  type EngineBody,
  type EngineParseResult,
  type EngineRequest,
  type SearchEngine,
  type SearchSource,
  readEngineEnvOptions,
} from './index.ts'

export const DEEPSEEK_API_ENGINE_ID = 'deepseek-api'

export const DEEPSEEK_API_ENDPOINT = 'https://api.deepseek.com/v1/tools/search'

/** Single-engine env override (the host also injects the shared keys map). */
export const DEEPSEEK_API_KEY_ENV = 'DSH_NETWORK_DEEPSEEK_API_KEY'

/**
 * The variable DeepSeek's own SDKs read. A user who already exported it for
 * chat completions should not have to duplicate the secret under a
 * plugin-scoped name; `resolveEngineApiKey` consults it AFTER the plugin env
 * var, so an explicit override still wins.
 */
export const DEEPSEEK_API_KEY_FALLBACK_ENV = 'DEEPSEEK_API_KEY'

/** Bearer header — spelling must match upstream exactly. */
export const DEEPSEEK_API_AUTH_HEADER = 'Authorization'

/** `count` is documented as 1..50; `query`/`ori_question` as 1..128 chars. */
const MIN_COUNT = 1
const MAX_COUNT = 50
const QUERY_CHARS = 128

const TITLE_CAP = 200
const SNIPPET_CAP = 600

/** Loose JSON parse — tolerates a BOM / leading whitespace. */
function parseJsonLoose(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(String(body ?? '').replace(/^\uFEFF/, '').trim())
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Whitespace-collapse + cap a string. */
function clip(s: string, cap = SNIPPET_CAP): string {
  const clean = String(s ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > cap ? `${clean.slice(0, cap - 1)}…` : clean
}

/**
 * Accept `date` only when it is a plausible RFC 3339 timestamp.
 *
 * The docs promise UTC RFC 3339, but the renderer prints the raw string, and
 * a broken upstream value (an epoch field read as a date, a year-0001
 * placeholder) is worse than no date at all. Same gate as Brave's
 * `page_age`: an ISO date whose year lands in [1990, next year].
 */
function plausiblePublishedAt(raw: unknown): string {
  const value = String(raw ?? '').trim()
  const match = /^(\d{4})-\d{2}-\d{2}T/.exec(value)
  if (!match) return ''
  const year = Number(match[1])
  const nextYear = new Date().getUTCFullYear() + 1
  if (year < 1990 || year > nextYear) return ''
  return value
}

/**
 * `count` for the request body. The CLI passes the call's result cap as
 * `perPage` (what the host sends for every engine); `max` is the standalone
 * path's spelling of the same thing. The server-provided value wins so a
 * per-call `count` argument is honored.
 */
function clampCount(perPage: unknown, max: unknown): number {
  const raw = typeof perPage === 'number' && Number.isFinite(perPage) ? perPage : max
  const v = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 10
  if (v < MIN_COUNT) return MIN_COUNT
  return Math.min(v, MAX_COUNT)
}

/**
 * `ori_question` / any other free-form string the API accepts. Too-long values
 * are DROPPED rather than truncated: a shortened question is a different
 * intent, and an over-long one would burn a request on a 400.
 */
function boundedText(raw: unknown): string {
  const v = typeof raw === 'string' ? raw.trim() : ''
  // Code points, not UTF-16 units: the API's limit is "Unicode characters",
  // and one emoji must not cost two of them.
  if (v === '' || Array.from(v).length > QUERY_CHARS) return ''
  return v
}

/**
 * `localization` must be an IP address. IPv4 is checked strictly (each octet
 * 0-255); IPv6 uses a looser hex/colon shape gate, which is enough to keep a
 * hostname or a sentence out of the field without shipping a full parser.
 * Anything else is dropped — the API has no use for it and would 400.
 */
function ipAddressValue(raw: unknown): string {
  const v = typeof raw === 'string' ? raw.trim() : ''
  if (v === '') return ''
  const octet = '(?:25[0-5]|2[0-4]\\d|1\\d{2}|[1-9]?\\d)'
  if (new RegExp(`^(?:${octet}\\.){3}${octet}$`).test(v)) return v
  if (v.includes(':') && /^[0-9a-f:]{2,45}$/i.test(v)) return v
  return ''
}

/**
 * Pick the one excerpt a hit carries.
 *
 * `summary` is the field DeepSeek documents as "适用于给模型阅读" and is what
 * this plugin's result card and evidence renderer consume, so it wins when
 * present; `snippet` is the shorter frontend excerpt and fills in when the
 * long one is missing; `content` is only returned when the caller asked for
 * `need_content` and is the last resort (its full body belongs to web_fetch,
 * not to a search result).
 */
function bestExcerpt(hit: Record<string, unknown>): string {
  for (const key of ['summary', 'snippet', 'content'] as const) {
    const value = typeof hit[key] === 'string' ? (hit[key] as string).trim() : ''
    if (value !== '') return value
  }
  return ''
}

/**
 * Compose the JSON body the Search API expects. Pure and sync; every option is
 * validated (or dropped) here so a typo in the settings textarea never reaches
 * a billed call.
 *
 * `need_content` is deliberately never sent: this plugin's `SearchSource` has
 * one excerpt field, so a full page body could only be truncated into it —
 * `web_fetch` is the tool for full pages.
 */
function buildDeepseekApiBody(
  query: string,
  options: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query: String(query ?? '').trim(),
    count: clampCount(options.perPage, options.max),
  }
  const oriQuestion = boundedText(options.oriQuestion)
  if (oriQuestion !== '') body.ori_question = oriQuestion
  const localization = ipAddressValue(options.localization)
  if (localization !== '') body.localization = localization
  return body
}

/**
 * Pure helper: build the request `buildRequests()` would have produced.
 * Exported so tests can verify the body shape and method without spinning up
 * a class (and so a future caller can reuse the wire shape).
 */
export function buildDeepseekApiRequest(
  query: string,
  options?: Readonly<Record<string, unknown>>,
): EngineRequest | null {
  const q = String(query ?? '').trim()
  if (q === '') return null
  return {
    key: DEEPSEEK_API_ENGINE_ID,
    url: DEEPSEEK_API_ENDPOINT,
    // POST-only JSON API; a GET has no URL-based spelling.
    method: 'POST',
    body: JSON.stringify(buildDeepseekApiBody(q, options ?? {})),
    contentType: 'application/json',
  }
}

/**
 * Parse one Search API response into at most `max` results.
 *
 * Recognized shape:
 *   { results: [ { title, url, snippet, summary, content, date, … } ] }
 *
 * A missing `results` array is a foreign body (the caller reports it); an
 * EMPTY array is a valid zero-hit answer, so it stays silent.
 */
export function parseDeepseekApiResults(body: string, max: number): SearchSource[] {
  const parsed = parseJsonLoose(body)
  if (!parsed || !Array.isArray(parsed.results)) return []
  const out: SearchSource[] = []
  const seen = new Set<string>()
  for (const raw of parsed.results) {
    if (out.length >= max) break
    if (!raw || typeof raw !== 'object') continue
    const hit = raw as Record<string, unknown>
    const url = String(hit.url ?? '').trim()
    if (url === '' || !/^https?:\/\//i.test(url)) continue
    if (seen.has(url)) continue
    seen.add(url)
    const title = String(hit.title ?? '').trim() || url
    const source: SearchSource = { url, title: clip(title, TITLE_CAP) || url }
    const excerpt = clip(bestExcerpt(hit))
    if (excerpt !== '') source.snippet = excerpt
    const date = plausiblePublishedAt(hit.date)
    if (date !== '') source.published_at = date
    out.push(source)
  }
  return out
}

/**
 * Best-effort extraction of DeepSeek's error message. The documented shape is
 * `{ error: { message, type, param, code } }`; tolerate a plain string or a
 * bare `message` too, because proxies in front of the API have their own
 * error envelopes.
 */
function errorBodyMessage(body: string): string {
  const parsed = parseJsonLoose(body)
  if (!parsed) return ''
  const error = parsed.error
  if (error && typeof error === 'object') {
    const e = error as Record<string, unknown>
    if (typeof e.message === 'string' && e.message.trim() !== '') return e.message.trim()
    if (typeof e.code === 'string' && e.code.trim() !== '') return e.code.trim()
  }
  if (typeof error === 'string') return error
  if (typeof parsed.message === 'string') return parsed.message
  return ''
}

export class DeepseekApiSearchEngine implements SearchEngine {
  readonly id = DEEPSEEK_API_ENGINE_ID
  readonly displayName = 'DeepSeek Search API'
  readonly endpoint = DEEPSEEK_API_ENDPOINT

  /**
   * Bearer token, host-injected key map first. No `optional` here on purpose:
   * the Search API has no keyless tier, so a missing key must short-circuit
   * before the wire instead of producing a mystery 401 (or a billed attempt
   * the user never authorized).
   */
  readonly auth: EngineAuth = {
    header: DEEPSEEK_API_AUTH_HEADER,
    scheme: 'bearer',
    apiKeyEnv: DEEPSEEK_API_KEY_ENV,
  }

  /** JSON API — minimal Accept; auth is injected by the CLI from `auth`. */
  readonly defaultHeaders: Readonly<Record<string, string>> = {
    Accept: 'application/json',
  }

  private envOptions(): Readonly<Record<string, unknown>> {
    return readEngineEnvOptions(this.id)
  }

  /**
   * Single-request compatibility path (parity with the other engines). The
   * request is a POST with a JSON body, so the meaningful artefact is the
   * endpoint — `parseMany` is what the CLI actually calls.
   */
  buildUrl(query: string, options?: Readonly<Record<string, string>>): string {
    void query
    void options
    return this.endpoint
  }

  buildRequests(query: string, options?: Readonly<Record<string, unknown>>): EngineRequest[] {
    const merged: Readonly<Record<string, unknown>> = {
      ...this.envOptions(),
      ...(options ?? {}),
    }
    const req = buildDeepseekApiRequest(query, merged)
    return req ? [req] : []
  }

  /**
   * Classify one response by status and parse its `results`.
   *
   * Every bucket names the fix: a key problem must not read as "check your
   * query", and an empty balance must not read as a rate limit.
   */
  parseMany(bodies: EngineBody[], max: number): EngineParseResult {
    const warnings: string[] = []
    const items: SearchSource[] = []

    for (const body of bodies) {
      if (body.error) {
        warnings.push(`${DEEPSEEK_API_ENGINE_ID}: ${body.error}`)
        continue
      }
      const status = body.status ?? 0
      const msg = errorBodyMessage(body.body)
      const detail = msg !== '' ? ` — ${clip(msg, 160)}` : ''

      // The CLI-synthesized "no key" body is an empty 401; a real rejected
      // key returns the OpenAI-shaped error. Both land here.
      if (status === 401) {
        warnings.push(
          `${DEEPSEEK_API_ENGINE_ID}: authentication failed (HTTP 401${detail}). ` +
            'Paste the DeepSeek API key in 网络 → 搜索引擎, or set ' +
            `${DEEPSEEK_API_KEY_ENV} (or ${DEEPSEEK_API_KEY_FALLBACK_ENV}) for a standalone run.`,
        )
        continue
      }
      if (status === 402) {
        warnings.push(
          `${DEEPSEEK_API_ENGINE_ID}: insufficient balance (HTTP 402${detail}). ` +
            'Top up the DeepSeek account; the Search API bills about ¥5 per 1,000 successful requests.',
        )
        continue
      }
      if (status === 400) {
        warnings.push(
          `${DEEPSEEK_API_ENGINE_ID}: request rejected (HTTP 400${detail}) — ` +
            'check the query length (1-128 chars) and the engine options',
        )
        continue
      }
      if (status === 403) {
        warnings.push(
          `${DEEPSEEK_API_ENGINE_ID}: access denied (HTTP 403${detail}) — ` +
            'check the account status and the key permissions',
        )
        continue
      }
      if (status === 429) {
        warnings.push(
          `${DEEPSEEK_API_ENGINE_ID}: rate limited (HTTP 429${detail}); ` +
            'the Search API allows 100 QPS per account — wait and retry',
        )
        continue
      }
      if (status === 408 || status >= 500) {
        warnings.push(
          `${DEEPSEEK_API_ENGINE_ID}: upstream error (HTTP ${status}${detail}). ` +
            'DeepSeek asks callers to wait and retry; this engine does not retry on its own.',
        )
        continue
      }
      if (status !== 0 && status !== 200) {
        warnings.push(`${DEEPSEEK_API_ENGINE_ID}: unexpected HTTP ${status}${detail}`)
        continue
      }

      const parsed = parseJsonLoose(body.body)
      if (!parsed) {
        warnings.push(`${DEEPSEEK_API_ENGINE_ID}: response was not JSON`)
        continue
      }
      const results = parsed.results
      if (!Array.isArray(results)) {
        warnings.push(`${DEEPSEEK_API_ENGINE_ID}: unexpected response shape (no \`results\`)`)
        continue
      }

      for (const item of parseDeepseekApiResults(body.body, max - items.length)) {
        items.push(item)
      }
    }

    return {
      items,
      warnings: warnings.length > 0 ? warnings : undefined,
      uncertainty: undefined,
    }
  }

  /** Single-body compatibility path (parity with the other engines). */
  parse(body: string, max: number): SearchSource[] {
    return parseDeepseekApiResults(body, max)
  }
}

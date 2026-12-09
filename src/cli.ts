#!/usr/bin/env node
/**
 * dsh-network CLI — the binary the dsh host plugin spawns.
 *
 * One process per call. Reads its arguments from argv (positional + flags),
 * runs exactly one of three jobs:
 *   - `-q <query>`           — Bing → DuckDuckGo → Baidu scrape-search
 *   - `-u <url>`            — undici-direct page fetch, Markdown body
 *   - `-X <method> <url>`   — undici-direct low-level HTTP request
 *
 * Outputs ONE structured JSON envelope on stdout (regardless of outcome):
 *
 *   {
 *     "ok": true | false,
 *     "results": [
 *       {
 *         "kind": "search" | "fetch" | "http",
 *         "engine": "bing" | "duckduckgo" | "baidu" | "undici",
 *         "status": "ok" | "degraded" | "unavailable",
 *         "summary": "...",
 *         "items":  [ ... ]            // search: citeable sources
 *         "content": "..."             // fetch: cleaned body
 *         "links":  [ { text, url } ]  // fetch: outgoing links
 *         "uncertainty": [ "..." ],    // epistemic flags
 *         "warnings":    [ "..." ],    // operational warnings
 *         "body":        "..."         // http: raw response body
 *         "headers":     [ ... ],      // http: response headers
 *         "statusCode":  200,          // fetch / http
 *         "finalUrl":    "...",        // fetch / http
 *         "contentType": "...",        // fetch / http
 *         "attempts":    [ ... ]       // for "unavailable" trace
 *       }
 *     ],
 *     "elapsedMs": 123
 *   }
 *
 * The host spawns this with `subprocess.spawnHidden` and reads stdout once.
 * Stderr is reserved for diagnostics and never carries the payload.
 */
import { runClientFetch } from './client.ts'
import { fetchPage } from './fetch.ts'
import { DEFAULT_MAX_TOTAL_CHARS } from './feed.ts'
import { runHttpRequest } from './http_request.ts'
import { downloadFile, DEFAULT_DOWNLOAD_MAX_BYTES, type DownloadDest } from './download.ts'
import { isPrivateHost, parseHttpUrl } from './network.ts'
import { composeSearchHeaders } from './search-headers.ts'
import {
  applyCacheToFetch,
  applyCacheToHttp,
  serveCachedEntry,
  sliceInfo,
  type CacheSlice,
  type ResultCache,
} from './cache.ts'
import {
  defaultRegistry,
  registerDefaultEngines,
  DEEPSEEK_API_ENGINE_ID,
  DEEPSEEK_API_KEY_FALLBACK_ENV,
  MOJEEK_FREE_CHALLENGE_MARKER,
  MOJEEK_FREE_ENGINE_ID,
  normalizeEngineId,
  normalizeEngineIds,
  type EngineBody,
  type SearchEngine,
  type SearchSource,
} from './engines/index.ts'
import { mojeekLogin } from './mojeek-login.ts'
import type { MojeekSession } from './mojeek-session.ts'
import {
  WEB_SITEMAP,
  categoriesInUse,
  findByDomain,
  listByCategory,
  renderPromptDigest,
  searchSitemap,
  summarize,
  buildSearchUrl,
  type WebSitemapCategory,
  type WebSitemapEntry,
  type WebSitemapEntrySummary,
} from './sitemap.js'

// Populate the process-wide registry exactly once per CLI invocation.
// `registerDefaultEngines` is idempotent: re-registering the same id
// replaces the existing engine, so a duplicate call is safe.
registerDefaultEngines(defaultRegistry)

interface SearchEntry {
  kind: 'search'
  engine: string
  status: 'ok' | 'degraded' | 'unavailable'
  summary: string
  items: SearchSource[]
  uncertainty: string[]
  warnings: string[]
  attempts: Array<{ engine: string; error?: string }>
}

interface FetchEntry {
  kind: 'fetch'
  engine: 'undici'
  status: 'ok' | 'unavailable'
  summary: string
  content: string
  links: Array<{ text: string; url: string }>
  uncertainty: string[]
  warnings: string[]
  statusCode: number
  finalUrl: string
  contentType: string
  attempts: Array<{ stage: string; error: string }>
  /** Present when the body was degraded to an inline preview (server mode). */
  cacheId?: string
  /** Full body length (present alongside cacheId). */
  contentLength?: number
  /** Present when the envelope is one paged slice of a cached body. */
  cacheSlice?: CacheSlice
}

interface HttpEntry {
  kind: 'http'
  engine: 'undici-direct'
  status: 'ok' | 'unavailable'
  summary: string
  body: string
  headers: Array<{ name: string; value: string }>
  statusCode: number
  statusText: string
  contentType: string
  finalUrl: string
  attempts: Array<{ stage: string; error: string }>
  /** Present when the body was degraded to an inline preview (server mode). */
  cacheId?: string
  /** Full body length (present alongside cacheId). */
  contentLength?: number
  /** Present when the envelope is one paged slice of a cached body. */
  cacheSlice?: CacheSlice
}

/**
 * web_sitemap lookup. Returns zero or more entries plus optional URL
 * resolutions — the LLM uses this to pick the right authoritative site
 * instead of generic search engines.
 */
interface SitemapEntry {
  kind: 'sitemap'
  engine: 'web_sitemap'
  status: 'ok' | 'unavailable'
  summary: string
  /** The matching entries (always present, possibly length 0). */
  entries: WebSitemapEntrySummary[]
  /** Optional resolved search URLs when `-d <domain> -q <query>` is used. */
  resolved: Array<{ domain: string; query: string; url: string }>
  /** The optional Markdown digest (only when `--digest` is set). */
  digest?: string
  uncertainty: string[]
  warnings: string[]
  attempts: Array<{ stage: string; error?: string }>
}

/**
 * web_download result. A download has no body to inline: the whole product
 * is the file, so the envelope reports WHERE it landed, how big it is and
 * what the bytes actually turned out to be.
 */
interface DownloadEntry {
  kind: 'download'
  engine: 'undici'
  status: 'ok' | 'unavailable'
  summary: string
  /** Absolute path of the written file. */
  path: string
  filename: string
  dest: 'tmp' | 'workspace'
  bytes: number
  statusCode: number
  statusText: string
  finalUrl: string
  contentType: string
  uncertainty: string[]
  warnings: string[]
  attempts: Array<{ stage: string; error: string }>
}

/**
 * `mojeek-login` result. This verb has no tool behind it: it exists to turn
 * the Altcha proof-of-work into the `chllg` cookie a standalone CLI run needs,
 * which the persistent server instead solves for itself.
 */
interface MojeekLoginEntry {
  kind: 'mojeek-login'
  engine: string
  status: 'ok' | 'unavailable'
  summary: string
  /** The `chllg=…` pair, ready to paste as the engine credential. */
  cookie: string
  /** ISO-8601 expiry read out of the cookie, or `''` when unknown. */
  expiresAt: string
  counter: number
  solveMs: number
  /** Counters tried before the key prefix matched. */
  powAttempts: number
  uncertainty: string[]
  warnings: string[]
}

type Entry = SearchEntry | FetchEntry | HttpEntry | SitemapEntry | DownloadEntry | MojeekLoginEntry
interface Envelope {
  ok: boolean
  results: Entry[]
  elapsedMs: number
  /** Only for help requests: the help text (server /invoke path). */
  help?: string
}

interface CliFlags {
  mode: 'search' | 'fetch' | 'http' | 'sitemap' | 'download' | 'help' | 'doctor' | 'server' | 'mojeek-login' | 'unknown'
  query?: string
  url?: string
  method?: string
  headers?: Record<string, string>
  body?: string
  contentType?: string
  timeoutMs: number
  maxResults: number
  format: 'markdown' | 'raw'
  allowPrivate: boolean
  redirectProtection: boolean
  protocolLock: boolean
  followRedirects: boolean
  engine?: string
  jsonSchema?: unknown
  /** Sitemap-only: filter by category. */
  sitemapCategory?: WebSitemapCategory
  /** Sitemap-only: minimum priority threshold. */
  sitemapMinPriority?: number
  /** Sitemap-only: when true, include the Markdown digest in the response. */
  sitemapDigest?: boolean
  /** Sitemap-only: resolve a single entry by domain. */
  sitemapDomain?: string
  /** Download-only: destination root selector (tmp | workspace). */
  dest?: 'tmp' | 'workspace'
  /** Download-only: explicit filename candidate (still sanitized). */
  filename?: string
  /** Download-only: byte cap; overrides DSH_NETWORK_DOWNLOAD_MAX_BYTES. */
  maxBytes?: number
  /** Server mode: persistent loopback HTTP server. */
  server?: boolean
  /** Server mode: fixed loopback port (default: ephemeral). */
  serverPort?: number
  /** Fetch/http paging: read one cached body slice instead of fetching. */
  cacheId?: string
  /** Fetch/http paging: starting character offset into the cached body. */
  offset?: number
  /** Fetch/http paging: slice length (also the sitemap entry cap). */
  limit?: number
  showHelp: boolean
}

const DEFAULT_TIMEOUT_MS = 25_000
const DEFAULT_MAX_RESULTS = 10

function parseFlags(argv: string[]): CliFlags {
  const flags: CliFlags = {
    mode: 'unknown',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxResults: DEFAULT_MAX_RESULTS,
    format: 'markdown',
    allowPrivate: false,
    redirectProtection: true,
    protocolLock: true,
    followRedirects: true,
    showHelp: false,
  }
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (arg === '-q' || arg === '--query') {
      flags.query = argv[++i] ?? ''
    } else if (arg === '-u' || arg === '--url') {
      flags.url = argv[++i] ?? ''
    } else if (arg === '-X' || arg === '--method') {
      flags.mode = 'http'
      flags.method = argv[++i] ?? 'GET'
    } else if (arg === '--timeout' || arg === '-t') {
      flags.timeoutMs = Number(argv[++i]) || DEFAULT_TIMEOUT_MS
    } else if (arg === '--max-results' || arg === '--count') {
      flags.maxResults = Number(argv[++i]) || DEFAULT_MAX_RESULTS
    } else if (arg === '--format') {
      const v = argv[++i] ?? 'markdown'
      if (v === 'raw') flags.format = 'raw'
    } else if (arg === '--allow-private-network') {
      flags.allowPrivate = true
    } else if (arg === '--no-redirect-protection') {
      flags.redirectProtection = false
    } else if (arg === '--no-protocol-lock') {
      flags.protocolLock = false
    } else if (arg === '--no-follow') {
      flags.followRedirects = false
    } else if (arg === '--engine') {
      const v = argv[++i]
      if (typeof v === 'string' && v.trim() !== '') flags.engine = v.trim().toLowerCase()
    } else if (arg === '--headers') {
      const raw = argv[++i]
      if (raw) try { flags.headers = JSON.parse(raw) } catch {}
    } else if (arg === '--body' || arg === '-d') {
      flags.body = argv[++i]
    } else if (arg === '--content-type') {
      flags.contentType = argv[++i]
    } else if (arg === '--json-schema') {
      try { flags.jsonSchema = JSON.parse(argv[++i] ?? '{}') } catch {}
    } else if (arg === '--category' || arg === '-c') {
      const v = argv[++i]
      if (typeof v === 'string' && v.trim() !== '') flags.sitemapCategory = v.trim().toLowerCase() as WebSitemapCategory
    } else if (arg === '--min-priority' || arg === '-p') {
      const v = Number(argv[++i])
      if (Number.isInteger(v) && v >= 1 && v <= 10) flags.sitemapMinPriority = v
    } else if (arg === '--digest') {
      flags.sitemapDigest = true
    } else if (arg === '--domain' || arg === '--sitemap-domain') {
      // Sitemap-only: avoid the bare `-d` short flag because it collides
      // with `--body` in http_request mode.
      const v = argv[++i]
      if (typeof v === 'string' && v.trim() !== '') flags.sitemapDomain = v.trim()
    } else if (arg === '--limit') {
      const v = Number(argv[++i])
      if (Number.isInteger(v) && v > 0) {
        flags.maxResults = v
        flags.limit = v
      }
    } else if (arg === '--offset') {
      const v = Number(argv[++i])
      if (Number.isInteger(v) && v >= 0) flags.offset = v
    } else if (arg === '--cache-id') {
      const v = argv[++i]
      if (typeof v === 'string' && v.trim() !== '') flags.cacheId = v.trim()
    } else if (arg === '--dest') {
      const v = String(argv[++i] ?? '').trim().toLowerCase()
      // Anything that is not literally `workspace` means `tmp`. An unknown
      // destination must never widen the blast radius, so there is no third
      // option to fall into.
      flags.dest = v === 'workspace' ? 'workspace' : 'tmp'
    } else if (arg === '--filename') {
      const v = argv[++i]
      if (typeof v === 'string' && v.trim() !== '') flags.filename = v.trim()
    } else if (arg === '--max-bytes') {
      const v = Number(argv[++i])
      if (Number.isInteger(v) && v > 0) flags.maxBytes = v
    } else if (arg === '--port') {
      const v = Number(argv[++i])
      if (Number.isInteger(v) && v > 0 && v <= 65535) flags.serverPort = v
    } else if (arg === 'server') {
      flags.mode = 'server'
      flags.server = true
    } else if (arg === 'search') {
      flags.mode = 'search'
    } else if (arg === 'fetch') {
      flags.mode = 'fetch'
    } else if (arg === 'http') {
      flags.mode = 'http'
    } else if (arg === 'sitemap' || arg === 'web_sitemap') {
      flags.mode = 'sitemap'
    } else if (arg === 'download' || arg === 'web_download') {
      flags.mode = 'download'
    } else if (arg === 'doctor') {
      flags.mode = 'doctor'
    } else if (arg === 'mojeek-login' || arg === 'mojeek_login') {
      flags.mode = 'mojeek-login'
    } else if (arg === '-h' || arg === '--help') {
      flags.showHelp = true
    } else if (arg.startsWith('-')) {
      // Unknown; ignored for forward compatibility.
    } else {
      positional.push(arg)
    }
  }
  if (flags.mode === 'http' && flags.url === undefined) {
    // `-X <method>` may be followed by URL as a positional arg.
    flags.url = positional.shift()
  }
  if (flags.mode === 'unknown') {
    if (positional[0] === 'server') flags.mode = 'server'
    else if (positional[0] === 'search') flags.mode = 'search'
    else if (positional[0] === 'fetch') flags.mode = 'fetch'
    else if (positional[0] === 'http') flags.mode = 'http'
    else if (positional[0] === 'sitemap' || positional[0] === 'web_sitemap') flags.mode = 'sitemap'
    else if (positional[0] === 'download' || positional[0] === 'web_download') flags.mode = 'download'
    else if (positional[0] === 'doctor') flags.mode = 'doctor'
    else if (positional[0] === 'mojeek-login' || positional[0] === 'mojeek_login') flags.mode = 'mojeek-login'
    else if (typeof flags.cacheId === 'string') flags.mode = 'http'
    // Bare `--cache-id` paging: the only producer in practice is the host's
    // http_request handler (web_fetch prefixes the `fetch` subcommand), and
    // that handler consumes the http-shaped entry's `body` field — so route
    // it to the http paging path rather than let it fall through to showHelp
    // (which returned an empty help envelope). Defect history: this used to
    // default to the fetch path, whose entry carries the slice in `content`;
    // the http host handler read `body`, so every paged read rendered an
    // empty body ("showing 0 of N chars").
    else if (typeof flags.url === 'string') flags.mode = 'fetch'
    else if (typeof flags.query === 'string') flags.mode = 'search'
  }
  if (flags.mode === 'unknown') flags.showHelp = true
  return flags
}

function helpText(): string {
  return [
    'dsh-network CLI',
    '',
    'Usage:',
    '  dsh-network search -q <query>            [options]   Free Bing→DDG→Baidu search',
    '  dsh-network fetch  -u <url>             [options]   Fetch URL → Markdown (or raw)',
    '  dsh-network http | dsh-network -X <METHOD> <url>   Low-level HTTP request / cache paging',
    '  dsh-network sitemap                      [options]   Look up the curated portals table (web_sitemap)',
    '  dsh-network download -u <url>           [options]   Save a binary file to tmp or the workspace (web_download)',
    '  dsh-network doctor                                   Readiness report (no network)',
    '  dsh-network mojeek-login                             Solve Mojeek\'s Altcha proof-of-work → chllg cookie',
    '  dsh-network server                       [options]   Persistent loopback HTTP server (host uses this)',
    '',
    'Options:',
    '  -q, --query        string     Search query (-q "rust vs go benchmarks")',
    '  --engine           string     Force one search engine by id (search mode); default: chain fallback',
    '  -u, --url          string     Target URL',
    '  -X, --method       string     HTTP method for http_request mode',
    '  -t, --timeout      int        Per-call timeout in milliseconds',
    '  --max-results, --count int    Cap on search results (search mode)',
    '  --format           raw|markdown  Fetch output format (fetch mode; default markdown)',
    '  --allow-private-network        Allow loopback / private / reserved targets (off by default)',
    '  --no-redirect-protection       Allow redirects to cross domains (same-domain redirects only by default)',
    '  --no-protocol-lock             Allow redirects to switch between http and https (locked by default)',
    '  --no-follow                   http_request: do not follow redirects',
    '  --headers          JSON       Request headers (JSON object)',
    '  -d, --body         string     Request body (text)',
    '  --content-type     string     Content-Type for the body',
    '  --json-schema      JSON       Optional JSON-Schema constraint for the engine',
    '  --cache-id         string     Fetch/http paging: read a cached body slice by id',
    '  --offset           int        Fetch/http paging: starting character offset (default 0)',
    '  --limit            int        Fetch/http paging: slice length (1-20000, default 4000)',
    '',
    'Sitemap options (web_sitemap subcommand):',
    '  -d, --domain       string     Resolve one entry by domain (e.g. github.com)',
    '  -c, --category     string     Filter by category (code-repos, qna, docs, ai-platforms, …)',
    '  -p, --min-priority int        Drop entries whose priority is below N (1..10)',
    '  --digest                       Also include a Markdown digest the model can paste into context',
    '  --limit           int        Cap on returned entries (default 10)',
    '  -h, --help                     This help',
    '',
    'Server options (server subcommand):',
    '  --port            int        Loopback port to listen on (default: ephemeral, printed on stdout)',
    '',
    'Download options (download subcommand):',
    '  --dest            tmp|workspace  Where to write: os.tmpdir()/dsh-network (default) or',
    '                                <workspace>/downloads. "workspace" needs DSH_NETWORK_WORKSPACE_DIR.',
    '  --filename        string     Preferred filename; still sanitized, and the extension is',
    '                                decided by the payload magic bytes (never by the URL alone)',
    '  --max-bytes       int        Byte cap for one download (default 100 MB; the transfer',
    '                                FAILS past the cap, it never truncates)',
    '',
    'Engine choices for search: bing, duckduckgo, baidu, so360, github, searxng, brave, mojeek-free, mojeek, tavily, deepseek-api.',
    'Default chain is the order given above; everything after the three default engines is opt-in.',
    'GitHub engine: hybrid REST search (repositories/code/issues/users). Code search needs',
    '  DSH_NETWORK_GITHUB_TOKEN; anonymous search is limited to 10 req/min per IP.',
    '360搜索 engine (`so360`): keyless Chinese index at https://www.so.com/s. IP rate-limited — a burst',
    '  earns a graphical captcha page (HTTP 200, titled 访问异常页面); the plugin reports it instead of',
    '  retrying. Clear it once at https://www.so.com in a browser. A page yields 5-7 organic hits',
    '  (AI-answer / image / video cards take the rest). `options`: pn (page, 2..100).',
    'Brave engine: keyed Search API (billed per query — no free tier). The key comes from the',
    '  host-injected DSH_NETWORK_SEARCH_ENGINE_API_KEYS map, or DSH_NETWORK_BRAVE_API_KEY for a',
    '  standalone run. Its `options` map (settings UI) accepts country, searchLang, uiLang,',
    '  freshness (pd|pw|pm|py or 2024-01-01to2024-06-30), safesearch (off|moderate|strict),',
    '  goggles (an http(s) URL), and offset (0-9). Without a key no request is sent.',
    'SearXNG engine: self-hosted metasearch JSON API (docs.searxng.org/dev/search_api.html). Endpoint:',
    '  DSH_NETWORK_SEARXNG_URL, default http://127.0.0.1:8888 (loopback/private endpoints are reached',
    '  automatically for this engine only — SSRF guards stay on for everything else). The instance must',
    '  enable `json` under `search.formats` in its settings.yml, or every request gets a 403.',
    'Mojeek engine (`mojeek-free`): Mojeek\'s own index behind an Altcha proof-of-work — NOT the',
    '  official billed Search API. The credential is a `chllg` cookie, never an API key:',
    '    - Auto (inside dsh): the persistent server solves the proof-of-work on the first search and',
    '      caches the cookie for ~30 days. Nothing to configure, nothing to paste;',
    '    - Manual (single-shot CLI only): `dsh-network mojeek-login` prints the cookie — export it as',
    '      DSH_NETWORK_MOJEEK_COOKIE, or store it as searchEngineApiKeys["mojeek-free"] in',
    '      ~/.dsh/dsh-network.json.',
    '  Registered last and absent from the default chain: an unconfigured install never touches it.',
    'Mojeek Search API (`mojeek`): Mojeek\'s official billed Search API (https://www.mojeek.com/support/api/...).',
    '  Every query is billed; without a key the engine sends NO request. The key rides in the URL itself',
    '  (?api_key=…), resolved from the host-injected DSH_NETWORK_SEARCH_ENGINE_API_KEYS map, or from the',
    '  DSH_NETWORK_MOJEEK_API_KEY env var for a standalone run. Response is JSON (`fmt=json`).',
    '  Optional `options` (settings UI; one key=value per line): s=1..1000 (start, 1-based paging),',
    '  t=1..100 (results per page), since=YYYYMMDD|day|month|year (recency), before=YYYYMMDD,',
    '  rb=GB|rbb=10 (region boost), lb=EN|lbb=100 (language boost), lr=EN,FR (β language restrict),',
    '  safe=0|1, date=0|1 (include last-modified date as published_at), cdate=0|1, size=0|1,',
    '  site=mojeek.com, fi/.example.com (max 25), fe, tlen=0..127, dlen=0..511, datewr=0|100, qm (excluded words).',
    'Tavily engine (`tavily`): Tavily Search API (https://docs.tavily.com/documentation/api-reference/endpoint/search).',
    '  POST https://api.tavily.com/search with a JSON body; auth is `Authorization: Bearer <key>`.',
    '  Bills 1 API credit per query at the default `search_depth=basic` (advanced = 2 credits).',
    '  Tavily uniquely supports a KEYLESS mode (no key ⇒ `X-Tavily-Access-Mode: keyless`, rate-limited),',
    '  so the engine stays reachable without a key — but the credential hop still feeds ',
    '  DSH_NETWORK_SEARCH_ENGINE_API_KEYS.tavily (or DSH_NETWORK_TAVILY_API_KEY for a standalone run)',
    '  to lift the limit.',
    '  Optional `options` (settings UI; one key=value per line): search_depth=advanced|basic|fast|ultra-fast',
    '  (default basic), topic=general|news|finance, time_range=day|week|month|year|d|w|m|y,',
    '  include_answer=true|false|basic|advanced, include_raw_content=false|markdown|text,',
    '  exclude_domains=ad.com,spam.com (comma-separated), include_favicon=true|false,',
    '  country=<country name> (only if topic=general), language=en|fr|zh-cn (ISO 639-1 or English name),',
    '  exact_match=true|false, safe_search=true|false. Unknown keys and out-of-vocabulary values',
    '  are dropped before the request is built, so a typo can\'t burn a billed call on a 422.',
    'DeepSeek Search API engine (`deepseek-api`): DeepSeek\'s hosted web search',
    '  (https://api-docs.deepseek.com/zh-cn/guides/search/). POST https://api.deepseek.com/v1/tools/search',
    '  with a JSON body; auth is `Authorization: Bearer <key>`. Bills about ¥5 per 1,000 successful',
    '  requests; without a key the engine sends NO request. The key comes from the host-injected',
    '  DSH_NETWORK_SEARCH_ENGINE_API_KEYS map, DSH_NETWORK_DEEPSEEK_API_KEY, or the SDK-standard',
    '  DEEPSEEK_API_KEY for a standalone run. Search operators (site:, -site:, "...", lang:, after:,',
    '  before:) pass through inside the query. Optional `options` (one key=value per line):',
    '  oriQuestion=<the user\'s original question, 1-128 chars>, localization=<IP address>.',
    '  NOT the same as `deepseek-official`: that one is the DSH-native, account-scoped provider;',
    '  `deepseek-api` is the standalone keyed HTTP API and the two never share a registration.',
    'web_sitemap: curated table of authoritative portals (domain, description, category, priority,',
    '  searchUrl template). Helps the model skip generic search for known sources.',
  ].join('\n')
}

interface ParsedConfig {
  fetchTimeoutMs: number
  searchTimeoutMs: number
  httpTimeoutMs: number
  maxBodyChars: number
  maxRedirects: number
  searchEngines: string[]
  searchMaxResults: number
  userAgent: string
  allowlist: string[]
  /**
   * Workspace root for `download --dest workspace`, supplied by the host's
   * per-invoke env snapshot. Empty means the destination is unavailable — the
   * CLI never falls back to `process.cwd()` on its own, because the server is
   * a long-lived child whose cwd is not the user's notion of "workspace".
   */
  workspaceDir: string
  /** Byte cap for one download (distinct from `maxBodyChars`, which caps a response preview). */
  downloadMaxBytes: number
  /** Optional GitHub token; enables the code index and raises search quota. */
  githubToken: string
  /**
   * Explicit GitHub index selection (empty = automatic intent routing).
   */
  githubIndexes: string[]
  /** GitHub repositories sort: '' (best match) | 'stars' | 'updated'. */
  githubSort: string
  /**
   * Per-engine API keys (`{ brave: '…', … }`), resolved from the host's
   * per-invoke env snapshot. The key stays on the CLI side: engines receive
   * only `hasApiKey`, and the CLI is what injects the auth header each
   * engine's `auth` block declares.
   */
  searchEngineApiKeys: Record<string, string>
  /**
   * Raw per-engine options (`{ brave: { country: 'DE' } }`) from the
   * settings UI's free-form textarea. Passed through to the engines, which
   * validate their own fields.
   */
  engineOptions: Record<string, unknown>
}

function readEnvInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name]
  if (!v) return fallback
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function readEnvString(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  return env[name] ?? fallback
}

function readEnvList(env: NodeJS.ProcessEnv, name: string): string[] {
  const v = env[name]
  if (!v) return []
  return v
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
}

/**
 * Parse a JSON object out of an env var, degrading to `{}` for anything
 * unset / malformed / not an object. Shared by the two maps the host
 * injects per invoke (engine API keys, engine options) so a bad snapshot
 * can never take a search down.
 */
function readEnvObject(env: NodeJS.ProcessEnv, name: string): Record<string, unknown> {
  const raw = env[name]
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* degrade to empty */
  }
  return {}
}

/** API keys map, filtered down to non-empty string values. */
function readEnvApiKeys(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = readEnvObject(env, 'DSH_NETWORK_SEARCH_ENGINE_API_KEYS')
  const out: Record<string, string> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (typeof value === 'string' && value.trim() !== '') out[normalizeEngineId(id)] = value.trim()
  }
  return out
}

/**
 * Resolve one keyed engine's credential.
 *
 * Order matters: the host's per-invoke keys map wins (it mirrors what the
 * settings UI holds), then the engine's own single-engine env var — which
 * is what makes a standalone `dsh-network search --engine brave` work when
 * the environment carries only that one secret. GitHub's long-standing
 * `DSH_NETWORK_GITHUB_TOKEN` joins the chain so the token that predates the
 * generic keys map keeps working; DeepSeek's own `DEEPSEEK_API_KEY` does the
 * same for its Search API, so a user who already exported the SDK variable
 * does not have to duplicate the secret under a plugin-scoped name.
 */
function resolveEngineApiKey(
  engine: SearchEngine,
  config: ParsedConfig,
  env: NodeJS.ProcessEnv,
): string {
  const mapped = config.searchEngineApiKeys[engine.id]
  if (typeof mapped === 'string' && mapped !== '') return mapped
  const authEnv = engine.auth?.apiKeyEnv
  if (authEnv) {
    const direct = env[authEnv]
    if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  }
  if (engine.id === 'github') {
    const legacy = env.DSH_NETWORK_GITHUB_TOKEN
    if (typeof legacy === 'string' && legacy.trim() !== '') return legacy.trim()
  }
  if (engine.id === DEEPSEEK_API_ENGINE_ID) {
    const sdk = env[DEEPSEEK_API_KEY_FALLBACK_ENV]
    if (typeof sdk === 'string' && sdk.trim() !== '') return sdk.trim()
  }
  return ''
}

/**
 * The credential placement for one keyed engine, according to the engine's
 * own `auth` declaration. Returns an empty pair for keyless engines (every
 * HTML scraper) and for a keyed engine with no key — the caller never gets
 * that far in the latter case: `requiresToken` short-circuits the request.
 *
 * Two placement modes exist (declared via `auth.in`):
 *
 *   `header` (the default and what Brave + Mojeek's `chllg` cookie use) —
 *   the key rides in a request header. `headers` is the dict to merge over
 *   `defaultHeaders`.
 *
 *   `query` (Mojeek's billed Search API is the first instance) — the key is a
 *   URL query parameter (`?api_key=…`). `headers` is empty because a missing
 *   or rejected `api_key` would otherwise show as a credential rejection on
 *   the wrong code path, and `queryParam` carries the `{ name, value }` pair
 *   so the engine can compose the URL itself. The CLI never inspects the
 *   URL after the engine builds it — neither to redact the key for logs nor
 *   to skip it on a retry; both would be silently wrong.
 *
 * Engines that want `query` mode compose their URL by reading the resolved
 * key out of `buildRequestOptions(engine, …).apiKey` (this function only
 * handles headers).
 */
function authFor(engine: SearchEngine, key: string): {
  headers: Record<string, string>
  queryParam: { name: string; value: string } | null
} {
  if (!engine.auth) return { headers: {}, queryParam: null }
  if (key === '') {
    // Keyless fallback: an `optional: true` engine that ships a
    // `fallbackHeader` (Tavily's `X-Tavily-Access-Mode: keyless` is the only
    // current instance) still gets a usable auth header when no key is
    // configured. Without `fallbackHeader` we send an unauthenticated request
    // — the engine stays reachable, just restricted to whatever its
    // keyless tier accepts.
    if (engine.auth.optional && engine.auth.fallbackHeader) {
      return {
        headers: { [engine.auth.fallbackHeader.name]: engine.auth.fallbackHeader.value },
        queryParam: null,
      }
    }
    return { headers: {}, queryParam: null }
  }
  if (engine.auth.in === 'query') {
    return { headers: {}, queryParam: { name: engine.auth.queryName ?? 'api_key', value: key } }
  }
  return {
    headers: { [engine.auth.header]: engine.auth.scheme === 'bearer' ? `Bearer ${key}` : key },
    queryParam: null,
  }
}

/**
 * The credential header for one keyed engine — legacy spelling kept as a
 * thin wrapper around `authFor` so the existing `runSearch` reads
 * unambiguously. New code should call `authFor` directly.
 */
function authHeadersFor(engine: SearchEngine, key: string): Record<string, string> {
  return authFor(engine, key).headers
}

/**
 * Resolve the CLI-side runtime config from an env snapshot.
 *
 * The single-shot CLI reads `process.env` directly. The persistent server
 * passes a per-invoke env snapshot (the host's live config) so live UI
 * edits take effect on the next tool call without restarting the server.
 */
function loadConfig(env: NodeJS.ProcessEnv = process.env): ParsedConfig {
  // The configured engine list comes from the env var; we accept any id
  // the registry knows about (case-insensitive). Unknown ids are dropped
  // here and the chain falls back to the registry's `fallback()`.
  const enginesRaw = normalizeEngineIds(
    (env.DSH_NETWORK_SEARCH_ENGINES ?? 'bing,duckduckgo,baidu')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0),
  )
  return {
    fetchTimeoutMs: readEnvInt(env, 'DSH_NETWORK_FETCH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
    searchTimeoutMs: readEnvInt(env, 'DSH_NETWORK_SEARCH_TIMEOUT_MS', 15_000),
    httpTimeoutMs: readEnvInt(env, 'DSH_NETWORK_HTTP_TIMEOUT_MS', 25_000),
    maxBodyChars: readEnvInt(env, 'DSH_NETWORK_MAX_BODY_CHARS', 3_000_000),
    maxRedirects: readEnvInt(env, 'DSH_NETWORK_MAX_REDIRECTS', 3),
    searchEngines: enginesRaw,
    searchMaxResults: readEnvInt(env, 'DSH_NETWORK_SEARCH_MAX_RESULTS', 10),
    userAgent: readEnvString(env, 'DSH_NETWORK_USER_AGENT', ''),
    githubToken: readEnvString(env, 'DSH_NETWORK_GITHUB_TOKEN', ''),
    githubIndexes: readEnvList(env, 'DSH_NETWORK_GITHUB_INDEXES'),
    githubSort: readEnvString(env, 'DSH_NETWORK_GITHUB_SORT', ''),
    allowlist: readEnvList(env, 'DSH_NETWORK_ALLOWLIST'),
    workspaceDir: readEnvString(env, 'DSH_NETWORK_WORKSPACE_DIR', '').trim(),
    downloadMaxBytes: readEnvInt(env, 'DSH_NETWORK_DOWNLOAD_MAX_BYTES', DEFAULT_DOWNLOAD_MAX_BYTES),
    searchEngineApiKeys: readEnvApiKeys(env),
    engineOptions: canonicalizeOptionKeys(readEnvObject(env, 'DSH_NETWORK_ENGINE_OPTIONS')),
  }
}

/**
 * Re-key the per-engine options map onto normalized engine ids, so a key
 * written by hand finds the engine (`config.engineOptions[engine.id]` is a
 * plain lookup — the reader never applies a spelling rule). The CLI's own
 * `readEngineEnvOptions` does the same for the direct env read.
 */
function canonicalizeOptionKeys(map: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [id, value] of Object.entries(map)) {
    out[normalizeEngineId(id)] = value
  }
  return out
}

/**
 * The options bag handed to `engine.buildRequests(query, options)`.
 *
 * The settings dialog's per-engine textarea (`searchEngineConfigs[id].options`
 * → `DSH_NETWORK_ENGINE_OPTIONS` → `config.engineOptions[id]`) is spread at the
 * TOP level as well as kept nested, and the spread comes FIRST on purpose.
 * Engines read their own fields from the top level (`buildBraveUrl` reads
 * `opts.country`, `buildMojeekUrl` reads `opts.s`), and a one-shot CLI gets
 * them from `process.env` via `readEngineEnvOptions` — which the persistent
 * server cannot see, because the host ships the options per `/invoke` instead
 * of in the child's environment.
 *
 * `apiKey` is only filled in for `auth.in === 'query'` engines (Mojeek's
 * official Search API). Headers-mode engines never see the key: the CLI
 * injects the header itself, and the secret doesn't ride on the options
 * bag the persistent server logs.
 */
function buildRequestOptions(
  engine: SearchEngine,
  perPage: number,
  hasApiKey: boolean,
  apiKey: string,
  config: ParsedConfig,
): Record<string, unknown> {
  const own = config.engineOptions[engine.id]
  return {
    ...(own && typeof own === 'object' && !Array.isArray(own) ? own : {}),
    hasToken: config.githubToken !== '',
    hasApiKey,
    perPage,
    indexes: config.githubIndexes,
    sort: config.githubSort,
    engineOptions: own,
    // Only `in: 'query'` engines read this; every other engine (Brave, the
    // chllg-cookie case) sees `hasApiKey: true` and lets `authFor()` inject
    // the header instead. Carrying the secret in the bag for a non-query
    // engine would put it on a path the engine has no reason to see.
    ...(engine.auth?.in === 'query' ? { apiKey } : {}),
  }
}

/**
 * The SearXNG engine targets a user-configured self-hosted instance whose
 * default endpoint is loopback (`http://127.0.0.1:8888`). Reaching that
 * instance IS the feature, so when the engine's own configured endpoint is
 * a private/loopback target we grant private-network access to THIS
 * engine's requests only. Every hop stays SSRF-validated + IP-pinned, and
 * no other engine or web_fetch path is affected. Public SearXNG instances
 * need no allowance (returns false → normal SSRF rules apply).
 */
function engineAllowsPrivate(engine: SearchEngine): boolean {
  if (engine.id !== 'searxng') return false
  try {
    return isPrivateHost(parseHttpUrl(engine.endpoint).host)
  } catch {
    return false
  }
}

/**
 * Run the search chain: iterate engines in configured order, fetching
 * each engine's URL and parsing the body until one yields ≥1 results.
 *
 * Each engine owns its URL shape and parser; this loop only handles
 * the fetch / telemetry / chain-fallthrough bookkeeping.
 */
async function runSearch(flags: CliFlags, config: ParsedConfig, ctx?: RunContext): Promise<SearchEntry> {
  const query = String(flags.query ?? '').trim()
  if (!query) {
    return {
      kind: 'search',
      engine: 'chain',
      status: 'unavailable',
      summary: 'missing -q <query>',
      items: [],
      uncertainty: [],
      warnings: [],
      attempts: [{ engine: 'chain', error: 'empty query' }],
    }
  }
  // The native provider belongs to the DSH host (credentials/account/audit).
  // Never silently filter it out and run Bing when this CLI has no host.
  if (flags.engine === 'deepseek-official' || (!flags.engine && config.searchEngines.includes('deepseek-official'))) {
    return {
      kind: 'search', engine: 'deepseek-official', status: 'unavailable',
      summary: 'DeepSeek native search is host-only; run this search through the DSH plugin, or explicitly select a CLI engine.',
      items: [], uncertainty: [], warnings: [],
      attempts: [{ engine: 'deepseek-official', error: 'native search requires the DSH host' }],
    }
  }
  const max = flags.maxResults || config.searchMaxResults
  const pinnedId = typeof flags.engine === 'string' && flags.engine !== ''
    ? normalizeEngineId(flags.engine)
    : ''
  const override = pinnedId === '' ? undefined : defaultRegistry.get(pinnedId)
  if (pinnedId !== '' && !override) {
    return {
      kind: 'search',
      engine: pinnedId,
      status: 'unavailable',
      summary: `unknown search engine "${pinnedId}"; available: ${defaultRegistry.all().map((e) => e.id).join(', ')}`,
      items: [],
      uncertainty: [],
      warnings: [],
      attempts: [{ engine: pinnedId, error: 'unknown engine id' }],
    }
  }
  const chain: readonly SearchEngine[] = override ? [override] : defaultRegistry.resolve(config.searchEngines)
  const attempts: Array<{ engine: string; error?: string }> = []
  // The CLI is the only holder of a credential: engines are told whether a
  // key exists (`hasApiKey`), never the key itself.
  const authEnv = ctx?.env ?? process.env
  for (const engine of chain) {
    let apiKey = engine.auth ? resolveEngineApiKey(engine, config, authEnv) : ''
    let hasApiKey = apiKey !== ''
    // A Mojeek search whose credential is missing gets one from the server's
    // session: the cookie IS the credential, and the host solved it once at
    // startup rather than asking the user to paste it.
    if (engine.id === MOJEEK_FREE_ENGINE_ID && ctx?.mojeekSession && !hasApiKey) {
      if (ctx.mojeekSession.cookie !== '') {
        apiKey = ctx.mojeekSession.cookie
        hasApiKey = true
      } else {
        const cookie = await ctx.mojeekSession.ensure({
          timeoutMs: config.searchTimeoutMs,
          allowlist: config.allowlist,
          allowPrivateNetwork: flags.allowPrivate,
          redirectProtection: flags.redirectProtection,
          protocolLock: flags.protocolLock,
          maxRedirects: config.maxRedirects,
        })
        if (cookie !== '') {
          apiKey = cookie
          hasApiKey = true
        }
      }
    }
    try {
      // A keyed engine with no key never reaches the network: the same
      // synthetic-401 path GitHub has always used for its token-gated code
      // index keeps the error classification on one code path.
      // `optional: true` engines (Tavily's documented keyless mode is the
      // current instance) bypass this gate — the request still ships, just
      // with `authFor`'s `fallbackHeader` instead of a real credential.
      const authBlocked = engine.auth !== undefined && !engine.auth.optional && !hasApiKey
      let headers: Record<string, string> = composeSearchHeaders({
        engineId: engine.id,
        defaultHeaders: engine.defaultHeaders,
        authHeaders: authHeadersFor(engine, apiKey),
        githubToken: config.githubToken,
        callerHeaders: flags.headers,
      })
      // Hybrid engines (e.g. GitHub) fan out into several parallel
      // requests and fuse the bodies themselves; classic engines stay
      // on the single-request path.
      const requests = engine.buildRequests?.(query, buildRequestOptions(engine, max, hasApiKey, apiKey, config))
      if (requests && requests.length > 0 && engine.parseMany) {
        let bodies = await Promise.all(
          requests.map(async (req): Promise<EngineBody> => {
            // A token-gated request with no token configured never hits
            // the network; the engine classifies the synthetic 401 on
            // the same code path as a real one.
            if ((req.requiresToken && config.githubToken === '') || authBlocked) {
              return { key: req.key, body: '', status: 401, headers: {} }
            }
            try {
              const fetched = await runClientFetch({
                url: req.url,
                method: req.method,
                body: req.body,
                contentType: req.contentType,
                timeoutMs: config.searchTimeoutMs,
                maxBytes: config.maxBodyChars,
                maxChars: config.maxBodyChars,
                maxRedirects: config.maxRedirects,
                userAgent: config.userAgent || undefined,
                allowlist: config.allowlist,
                allowPrivateNetwork: flags.allowPrivate || engineAllowsPrivate(engine),
                redirectProtection: flags.redirectProtection,
                protocolLock: flags.protocolLock,
                // Engine's profile + credential + caller overrides. Engine
                // values go in first so caller overrides win.
                headers: { ...headers, ...(req.headers ?? {}) },
              })
              return { key: req.key, body: fetched.body, status: fetched.status, headers: fetched.headers }
            } catch (error) {
              return { key: req.key, body: '', status: 0, headers: {}, error: (error as Error).message }
            }
          }),
        )
        let result = engine.parseMany(bodies, max)
        // A 200 that is really the Altcha challenge page means the cookie is
        // stale or was revoked. Parsing it would report a silent zero-hit
        // answer, so the session re-solves and the SAME call retries with the
        // fresh cookie — the user never sees a stale-cookie warning.
        if (
          engine.id === MOJEEK_FREE_ENGINE_ID && hasApiKey && ctx?.mojeekSession &&
          result.items.length === 0 && bodies.length === 1 &&
          (bodies[0]?.status ?? 0) === 200 &&
          MOJEEK_FREE_CHALLENGE_MARKER.test(bodies[0]?.body ?? '')
        ) {
          ctx.mojeekSession.invalidate()
          const refreshed = await ctx.mojeekSession.ensure({
            timeoutMs: config.searchTimeoutMs,
            allowlist: config.allowlist,
            allowPrivateNetwork: flags.allowPrivate,
            redirectProtection: flags.redirectProtection,
            protocolLock: flags.protocolLock,
            maxRedirects: config.maxRedirects,
          })
          if (refreshed !== '') {
            apiKey = refreshed
            hasApiKey = true
            headers = composeSearchHeaders({
              engineId: engine.id,
              defaultHeaders: engine.defaultHeaders,
              authHeaders: authHeadersFor(engine, apiKey),
              githubToken: config.githubToken,
              callerHeaders: flags.headers,
            })
            const retryRequests = engine.buildRequests?.(query, buildRequestOptions(engine, max, hasApiKey, apiKey, config))
            // Same gate as the outer authBlocked — see that comment for the
            // optional-key rule. The retry path mirrors it so a re-solved
            // Mojeek cookie wouldn't be the only reason Tavily's keyless path
            // got to ignore its own credential gate.
            const retryAuthBlocked = engine.auth !== undefined && !engine.auth.optional && !hasApiKey
            if (retryRequests && retryRequests.length > 0) {
              bodies = await Promise.all(
                retryRequests.map(async (req): Promise<EngineBody> => {
                  if ((req.requiresToken && config.githubToken === '') || retryAuthBlocked) {
                    return { key: req.key, body: '', status: 401, headers: {} }
                  }
                  try {
                    const fetched = await runClientFetch({
                      url: req.url,
                      method: req.method,
                      body: req.body,
                      contentType: req.contentType,
                      timeoutMs: config.searchTimeoutMs,
                      maxBytes: config.maxBodyChars,
                      maxChars: config.maxBodyChars,
                      maxRedirects: config.maxRedirects,
                      userAgent: config.userAgent || undefined,
                      allowlist: config.allowlist,
                      allowPrivateNetwork: flags.allowPrivate || engineAllowsPrivate(engine),
                      redirectProtection: flags.redirectProtection,
                      protocolLock: flags.protocolLock,
                      headers: { ...headers, ...(req.headers ?? {}) },
                    })
                    return { key: req.key, body: fetched.body, status: fetched.status, headers: fetched.headers }
                  } catch (error) {
                    return { key: req.key, body: '', status: 0, headers: {}, error: (error as Error).message }
                  }
                }),
              )
              result = engine.parseMany(bodies, max)
            }
          }
        }
        if (result.items.length > 0) {
          return {
            kind: 'search',
            engine: engine.id,
            status: 'ok',
            summary: `${result.items.length} sources from ${engine.id}`,
            items: result.items,
            uncertainty: result.uncertainty ?? [],
            warnings: result.warnings ?? [],
            attempts,
          }
        }
        // The reason a zero-hit engine produced nothing is the only thing the
        // caller has to act on (a missing API key, a rate limit, a 403 on a
        // self-hosted instance). `engine.parseMany` already classified it, so
        // carry that text into the attempt trail — the generic fallback turns
        // an actionable "no key" into a useless "no results in bodies".
        const why = [...(result.warnings ?? []), ...(result.uncertainty ?? [])].join('; ')
        attempts.push({ engine: engine.id, error: why || 'no results in bodies' })
        continue
      }
      if (authBlocked) {
        attempts.push({
          engine: engine.id,
          error: `missing API key (${engine.auth?.apiKeyEnv ?? 'engine credential'})`,
        })
        continue
      }
      const url = engine.buildUrl(query)
      // Search engines need the RAW HTML to run their own parsers, so they
      // talk to the transport layer (`runClientFetch`) directly — never the
      // web_fetch formatting layer.
      const fetched = await runClientFetch({
        url,
        timeoutMs: config.searchTimeoutMs,
        maxBytes: config.maxBodyChars,
        maxChars: config.maxBodyChars,
        maxRedirects: config.maxRedirects,
        userAgent: config.userAgent || undefined,
        allowlist: config.allowlist,
        allowPrivateNetwork: flags.allowPrivate || engineAllowsPrivate(engine),
        redirectProtection: flags.redirectProtection,
        protocolLock: flags.protocolLock,
        // Engine's profile + caller overrides. Engine values go in
        // first so caller overrides win (e.g. user-supplied UA).
        headers: { ...headers, ...(flags.headers ?? {}) },
      })
      const sources = engine.parse(fetched.body, max)
      if (sources.length > 0) {
        return {
          kind: 'search',
          engine: engine.id,
          status: 'ok',
          summary: `${sources.length} sources from ${engine.id}`,
          items: sources,
          uncertainty: [],
          warnings: [],
          attempts,
        }
      }
      attempts.push({ engine: engine.id, error: 'no results in body' })
    } catch (error) {
      attempts.push({ engine: engine.id, error: (error as Error).message })
    }
  }
  return {
    kind: 'search',
    engine: 'chain',
    status: 'unavailable',
    summary: `All search engines failed: ${attempts.map((a) => `${a.engine}: ${a.error}`).join('; ')}`,
    items: [],
    uncertainty: [],
    warnings: [],
    attempts,
  }
}

async function runFetch_(flags: CliFlags, config: ParsedConfig, cache?: ResultCache): Promise<FetchEntry> {
  // Paging path: `--cache-id` serves one slice of a previously stored body.
  // No network, no URL required — the cache holds the full body.
  if (typeof flags.cacheId === 'string' && flags.cacheId !== '') {
    const sliced = cache ? cache.slice(flags.cacheId, flags.offset, flags.limit) : null
    if (!sliced) {
      return {
        kind: 'fetch',
        engine: 'undici',
        status: 'unavailable',
        summary: `unknown cacheId "${flags.cacheId}" (server mode only; cache may have been evicted)`,
        content: '',
        links: [],
        uncertainty: [],
        warnings: [],
        statusCode: 0,
        finalUrl: '',
        contentType: '',
        attempts: [{ stage: 'cache', error: 'unknown cacheId' }],
      }
    }
    return {
      kind: 'fetch',
      engine: 'undici',
      status: 'ok',
      summary: `cached content slice [${sliced.slice.start}-${sliced.slice.end}/${sliced.slice.total}] (cacheId ${flags.cacheId})`,
      content: sliced.body,
      links: [],
      uncertainty: [],
      warnings: sliced.slice.more
        ? [`More content: offset ${sliced.slice.end} (limit ${sliced.slice.limit}).`]
        : [],
      statusCode: 200,
      finalUrl: '',
      contentType: '',
      attempts: [],
      cacheId: flags.cacheId,
      contentLength: sliced.slice.total,
      cacheSlice: sliceInfo(sliced.slice),
    }
  }
  const url = String(flags.url ?? '').trim()
  if (!url || !/^https?:\/\//i.test(url)) {
    return {
      kind: 'fetch',
      engine: 'undici',
      status: 'unavailable',
      summary: 'missing or non-http(s) URL',
      content: '',
      links: [],
      uncertainty: [],
      warnings: [],
      statusCode: 0,
      finalUrl: '',
      contentType: '',
      attempts: [{ stage: 'input', error: 'bad URL' }],
    }
  }
  try {
    const r = await fetchPage({
      url,
      format: flags.format,
      timeoutMs: flags.timeoutMs || config.fetchTimeoutMs,
      maxBytes: config.maxBodyChars,
      maxChars: config.maxBodyChars,
      maxRedirects: config.maxRedirects,
      userAgent: config.userAgent || undefined,
      allowlist: config.allowlist,
      allowPrivateNetwork: flags.allowPrivate,
      redirectProtection: flags.redirectProtection,
      protocolLock: flags.protocolLock,
      headers: flags.headers,
      // With a result cache behind it, a feed is rendered WHOLE: the cache
      // carries the tail and the model pages it by cacheId, an in-memory
      // slice that costs no second GET. Without one the whole render would
      // have to cross a child-process stdout pipe, so the inline budget
      // applies.
      feedBudget: cache ? null : DEFAULT_MAX_TOTAL_CHARS,
    })
    const warnings: string[] = [...r.warnings]
    if (r.truncated) warnings.push(`Content truncated at ${config.maxBodyChars} characters.`)
    if (r.redirectChain.length > 0) warnings.push(`Followed ${r.redirectChain.length} redirect(s) to ${r.finalUrl}.`)
    if (flags.allowPrivate) warnings.push('Private network protection was disabled for this fetch.')
    if (!flags.redirectProtection) warnings.push('Redirect protection was disabled for this fetch (cross-domain hops allowed).')
    if (!flags.protocolLock) warnings.push('Protocol lock was disabled for this fetch (http/https switches allowed).')
    const uncertainty: string[] = []
    if (r.content.length < 200) uncertainty.push('Very little text came back. The page is probably JS-rendered; this fetch did not run JavaScript.')
    // Dedup: a warm cache hit for the same URL+format skips the network.
    const dedupKey = `fetch|${flags.format}|${r.finalUrl}`
    const cached = cache ? cache.getByKey(dedupKey) : undefined
    if (cached) {
      const hitWarnings = [...warnings]
      // Over-cap hits must keep the degrade shape (preview + cacheId) —
      // returning cached.content verbatim reinstated the full body.
      const served = serveCachedEntry(cached, hitWarnings)
      return {
        kind: 'fetch',
        engine: 'undici',
        status: 'ok',
        summary: `${r.title ?? r.finalUrl} (cached, HTTP ${r.statusCode} ${r.statusText})`,
        content: served.content,
        links: r.links,
        uncertainty,
        warnings: hitWarnings,
        statusCode: r.statusCode,
        finalUrl: r.finalUrl,
        contentType: r.contentType,
        attempts: [],
        cacheId: cached.id,
        contentLength: served.contentLength,
      }
    }
    const degraded = applyCacheToFetch(
      {
        content: r.content,
        contentType: r.contentType,
        finalUrl: r.finalUrl,
        previewCutAt: r.previewCutAt,
        warnings,
      },
      cache,
      dedupKey,
    )
    return {
      kind: 'fetch',
      engine: 'undici',
      status: 'ok',
      summary: `${r.title ?? r.finalUrl} (undici fetch, HTTP ${r.statusCode} ${r.statusText})`,
      content: degraded.content,
      links: r.links,
      uncertainty,
      warnings,
      statusCode: r.statusCode,
      finalUrl: r.finalUrl,
      contentType: r.contentType,
      attempts: [],
      cacheId: degraded.cacheId,
      contentLength: degraded.contentLength,
    }
  } catch (error) {
    return {
      kind: 'fetch',
      engine: 'undici',
      status: 'unavailable',
      summary: (error as Error).message,
      content: '',
      links: [],
      uncertainty: [],
      warnings: [],
      statusCode: 0,
      finalUrl: '',
      contentType: '',
      attempts: [{ stage: 'fetch', error: (error as Error).message }],
    }
  }
}

async function runHttp(flags: CliFlags, config: ParsedConfig, cache?: ResultCache): Promise<HttpEntry> {
  // Paging path: `--cache-id` serves one slice of a previously stored body.
  if (typeof flags.cacheId === 'string' && flags.cacheId !== '') {
    const sliced = cache ? cache.slice(flags.cacheId, flags.offset, flags.limit) : null
    if (!sliced) {
      return {
        kind: 'http',
        engine: 'undici-direct',
        status: 'unavailable',
        summary: `unknown cacheId "${flags.cacheId}" (server mode only; cache may have been evicted)`,
        body: '',
        headers: [],
        statusCode: 0,
        statusText: '',
        contentType: '',
        finalUrl: '',
        attempts: [{ stage: 'cache', error: 'unknown cacheId' }],
      }
    }
    return {
      kind: 'http',
      engine: 'undici-direct',
      status: 'ok',
      summary: `cached body slice [${sliced.slice.start}-${sliced.slice.end}/${sliced.slice.total}] (cacheId ${flags.cacheId})`,
      body: sliced.body,
      headers: [],
      statusCode: 200,
      statusText: 'OK',
      contentType: '',
      finalUrl: '',
      attempts: [],
      cacheId: flags.cacheId,
      contentLength: sliced.slice.total,
      cacheSlice: sliceInfo(sliced.slice),
    }
  }
  const url = String(flags.url ?? '').trim()
  const method = String(flags.method ?? 'GET').toUpperCase()
  if (!url) {
    return {
      kind: 'http',
      engine: 'undici-direct',
      status: 'unavailable',
      summary: 'missing URL',
      body: '',
      headers: [],
      statusCode: 0,
      statusText: '',
      contentType: '',
      finalUrl: '',
      attempts: [{ stage: 'input', error: 'missing URL' }],
    }
  }
  try {
    const r = await runHttpRequest({
      url,
      method,
      headers: flags.headers,
      body: flags.body,
      contentType: flags.contentType,
      timeoutMs: flags.timeoutMs || config.httpTimeoutMs,
      followRedirects: flags.followRedirects,
      maxBytes: config.maxBodyChars,
      maxChars: config.maxBodyChars,
      userAgent: config.userAgent || undefined,
      allowlist: config.allowlist,
      allowPrivateNetwork: flags.allowPrivate,
      redirectProtection: flags.redirectProtection,
      protocolLock: flags.protocolLock,
    })
    const httpWarnings: string[] = []
    if (r.meta.truncated) httpWarnings.push(`Body truncated at ${r.meta.maxChars} characters.`)
    if (r.meta.redirectChain.length > 0) httpWarnings.push(`Followed ${r.meta.redirectChain.length} redirect(s) to ${r.finalUrl}.`)
    if (flags.allowPrivate) httpWarnings.push('Private network protection was disabled for this request.')
    if (!flags.redirectProtection) httpWarnings.push('Redirect protection was disabled for this request (cross-domain hops allowed).')
    if (!flags.protocolLock) httpWarnings.push('Protocol lock was disabled for this request (http/https switches allowed).')
    // Dedup: a warm cache hit for the same method+URL skips the network.
    const dedupKey = `http|${method}|${r.finalUrl}`
    const cached = cache ? cache.getByKey(dedupKey) : undefined
    if (cached) {
      const hitWarnings = [...httpWarnings]
      // Same degrade shape as the fetch dedup path: over-cap entries must
      // come back as preview + cacheId, never the full body inline.
      const served = serveCachedEntry(cached, hitWarnings)
      return {
        kind: 'http',
        engine: 'undici-direct',
        status: 'ok',
        summary: `HTTP ${r.status} ${method} ${r.finalUrl} (cached)`,
        body: served.content,
        headers: r.headers,
        statusCode: r.status,
        statusText: r.statusText,
        contentType: r.contentType,
        finalUrl: r.finalUrl,
        attempts: [],
        cacheId: cached.id,
        contentLength: served.contentLength,
      }
    }
    const degraded = applyCacheToHttp(
      {
        body: r.body,
        contentType: r.contentType,
        finalUrl: r.finalUrl,
        warnings: httpWarnings,
      },
      cache,
      dedupKey,
    )
    return {
      kind: 'http',
      engine: 'undici-direct',
      status: 'ok',
      summary: `HTTP ${r.status} ${method} ${r.finalUrl}`,
      body: degraded.body,
      headers: r.headers,
      statusCode: r.status,
      statusText: r.statusText,
      contentType: r.contentType,
      finalUrl: r.finalUrl,
      attempts: [],
      cacheId: degraded.cacheId,
      contentLength: degraded.contentLength,
    }
  } catch (error) {
    return {
      kind: 'http',
      engine: 'undici-direct',
      status: 'unavailable',
      summary: (error as Error).message,
      body: '',
      headers: [],
      statusCode: 0,
      statusText: '',
      contentType: '',
      finalUrl: '',
      attempts: [{ stage: 'http_request', error: (error as Error).message }],
    }
  }
}

/**
 * web_download: fetch one URL and write the bytes to disk.
 *
 * Deliberately NOT wired to the result cache (the other three network modes
 * all are). The cache stores strings keyed by `fetch|format|url` and serves
 * previews; a download's product is a file, so a warm hit could only rewrite
 * it or hand back a stale copy of it. Re-downloading is cheap; a silently
 * clobbered workspace file is not.
 */
async function runDownload(flags: CliFlags, config: ParsedConfig): Promise<DownloadEntry> {
  const fail = (summary: string, stage: string, error: string): DownloadEntry => ({
    kind: 'download',
    engine: 'undici',
    status: 'unavailable',
    summary,
    path: '',
    filename: '',
    dest: (flags.dest ?? 'tmp') as DownloadDest,
    bytes: 0,
    statusCode: 0,
    statusText: '',
    finalUrl: '',
    contentType: '',
    uncertainty: [],
    warnings: [],
    attempts: [{ stage, error }],
  })
  const url = String(flags.url ?? '').trim()
  if (!url || !/^https?:\/\//i.test(url)) {
    return fail('missing or non-http(s) URL', 'input', 'bad URL')
  }
  const dest: DownloadDest = flags.dest === 'workspace' ? 'workspace' : 'tmp'
  if (dest === 'workspace' && config.workspaceDir === '') {
    return fail(
      'workspace destination unavailable: the host did not provide a workspace root',
      'input',
      'no workspace root',
    )
  }
  try {
    const r = await downloadFile({
      url,
      dest,
      filename: flags.filename,
      workspaceRoot: config.workspaceDir,
      timeoutMs: flags.timeoutMs || config.fetchTimeoutMs,
      maxBytes: flags.maxBytes ?? config.downloadMaxBytes,
      maxRedirects: config.maxRedirects,
      userAgent: config.userAgent || undefined,
      allowlist: config.allowlist,
      allowPrivateNetwork: flags.allowPrivate,
      redirectProtection: flags.redirectProtection,
      protocolLock: flags.protocolLock,
    })
    const warnings = [...r.warnings]
    if (flags.allowPrivate) warnings.push('Private network protection was disabled for this download.')
    if (!flags.redirectProtection) warnings.push('Redirect protection was disabled (cross-domain hops allowed).')
    if (!flags.protocolLock) warnings.push('Protocol lock was disabled (http/https switches allowed).')
    const uncertainty: string[] = []
    if (r.status >= 400) {
      // A 404 body is still a file on disk. Say so loudly rather than let a
      // saved error page read as a successful download.
      warnings.push(`The server answered HTTP ${r.status} ${r.statusText}; the file is the response body, not the file you asked for.`)
    }
    return {
      kind: 'download',
      engine: 'undici',
      status: 'ok',
      summary: `${r.filename} (${r.bytes} bytes, HTTP ${r.status})`,
      path: r.path,
      filename: r.filename,
      dest: r.dest,
      bytes: r.bytes,
      statusCode: r.status,
      statusText: r.statusText,
      finalUrl: r.finalUrl,
      contentType: r.contentType,
      uncertainty,
      warnings,
      attempts: [],
    }
  } catch (error) {
    return fail((error as Error).message, 'download', (error as Error).message)
  }
}

/**
 * Web sitemap lookup. Pure (no I/O); the data lives in `sitemap.ts`.
 *
 * Modes:
 *   - `dsh-network sitemap`                       → top-N by priority
 *   - `dsh-network sitemap -q "rust package"`     → fuzzy match
 *   - `dsh-network sitemap --domain github.com`   → exact lookup
 *   - `dsh-network sitemap -c ai-platforms`       → category filter
 *   - `dsh-network sitemap -p 9`                  → priority threshold
 *   - `dsh-network sitemap --digest`              → include Markdown digest
 *   - `dsh-network sitemap --domain github.com -q "rust"` → resolve search URL
 */
async function runSitemap(flags: CliFlags): Promise<SitemapEntry> {
  const limit = flags.maxResults || 10
  const attempts: Array<{ stage: string; error?: string }> = []
  const warnings: string[] = []
  const uncertainty: string[] = []
  let entries: WebSitemapEntry[] = []
  let resolved: Array<{ domain: string; query: string; url: string }> = []
  try {
    if (flags.sitemapDomain) {
      const direct = findByDomain(flags.sitemapDomain)
      if (!direct) {
        return {
          kind: 'sitemap',
          engine: 'web_sitemap',
          status: 'unavailable',
          summary: `no entry for domain "${flags.sitemapDomain}"`,
          entries: [],
          resolved: [],
          uncertainty: [],
          warnings: [],
          attempts: [{ stage: 'lookup', error: 'unknown domain' }],
        }
      }
      entries = [direct]
      if (typeof flags.query === 'string' && flags.query.trim() !== '') {
        const url = buildSearchUrl(direct.domain, flags.query)
        if (url) resolved = [{ domain: direct.domain, query: flags.query, url }]
        else uncertainty.push(`domain "${direct.domain}" has no search-URL template`)
      }
    } else if (flags.sitemapCategory) {
      // Validate the category label before filtering so the user gets
      // a useful error instead of a silent empty list.
      const known = new Set<string>(categoriesInUse())
      if (!known.has(flags.sitemapCategory)) {
        attempts.push({ stage: 'category', error: `unknown category "${flags.sitemapCategory}"` })
        return {
          kind: 'sitemap',
          engine: 'web_sitemap',
          status: 'unavailable',
          summary: `unknown category "${flags.sitemapCategory}"; valid: ${categoriesInUse().join(', ')}`,
          entries: [],
          resolved: [],
          uncertainty: [],
          warnings: [],
          attempts,
        }
      }
      entries = listByCategory(flags.sitemapCategory)
      if (typeof flags.sitemapMinPriority === 'number') {
        entries = entries.filter((e) => e.priority >= flags.sitemapMinPriority!)
      }
      entries = entries.slice(0, limit)
    } else {
      entries = searchSitemap(flags.query ?? '', {
        minPriority: flags.sitemapMinPriority,
        limit,
      })
    }
  } catch (error) {
    return {
      kind: 'sitemap',
      engine: 'web_sitemap',
      status: 'unavailable',
      summary: (error as Error).message,
      entries: [],
      resolved: [],
      uncertainty,
      warnings,
      attempts: [{ stage: 'sitemap', error: (error as Error).message }],
    }
  }
  if (entries.length === 0) uncertainty.push('no entries matched the requested filter')
  return {
    kind: 'sitemap',
    engine: 'web_sitemap',
    status: 'ok',
    summary: `${entries.length} portal(s)${resolved.length ? `, ${resolved.length} search URL(s)` : ''}`,
    entries: entries.map(summarize),
    resolved,
    digest: flags.sitemapDigest ? renderPromptDigest({
      query: flags.query,
      category: flags.sitemapCategory,
      minPriority: flags.sitemapMinPriority,
      limit,
    }) : undefined,
    uncertainty,
    warnings,
    attempts,
  }
}

async function doctor(config: ParsedConfig, env: NodeJS.ProcessEnv = process.env): Promise<SearchEntry> {
  // No network, no quota: report the resolved config and reachable engines.
  const github = config.githubIndexes.length > 0 ? `indexes=${config.githubIndexes.join(',')}` : 'indexes=auto'
  const searxngUrl = defaultRegistry.get('searxng')?.endpoint ?? 'unset'
  // Every registered engine that DECLARES a credential: `key` / `no key`
  // is the difference between a billed call and a synthesized 401, so a
  // readiness probe has to say it out loud.
  const keyed = defaultRegistry
    .all()
    .filter((e) => e.auth !== undefined)
    .map((e) => `${e.id}=${resolveEngineApiKey(e, config, env) !== '' ? 'key' : 'no key'}`)
    .join(' ')
  return {
    kind: 'search',
    engine: 'doctor',
    status: 'ok',
    summary: `engines=${config.searchEngines.join(',')} fetchTimeoutMs=${config.fetchTimeoutMs} httpTimeoutMs=${config.httpTimeoutMs} allowlist=${config.allowlist.length} githubToken=${config.githubToken !== '' ? 'set' : 'unset'} github${github}${config.githubSort ? ` sort=${config.githubSort}` : ''} searxngUrl=${searxngUrl} apiKeys=[${keyed}] sitemap=${WEB_SITEMAP.length}`,
    items: [],
    uncertainty: [],
    warnings: [],
    attempts: [],
  }
}

/**
 * `mojeek-login` — run Mojeek's Altcha flow once and print the cookie.
 *
 * Deliberately a verb of its own rather than something a search does inline:
 * three requests per search (challenge → verify → search) would spend the
 * per-IP burst budget several times faster than the single GET a stored
 * cookie allows. The persistent server sidesteps this with a `MojeekSession`;
 * a one-shot CLI has nowhere to cache, so it asks for the cookie once.
 */
async function runMojeekLogin(flags: CliFlags, config: ParsedConfig): Promise<MojeekLoginEntry> {
  const outcome = await mojeekLogin({
    timeoutMs: config.searchTimeoutMs,
    allowlist: config.allowlist,
    allowPrivateNetwork: flags.allowPrivate,
    redirectProtection: flags.redirectProtection,
    protocolLock: flags.protocolLock,
    maxRedirects: config.maxRedirects,
  })
  const base = {
    kind: 'mojeek-login' as const,
    engine: MOJEEK_FREE_ENGINE_ID,
    cookie: outcome.cookie,
    expiresAt: outcome.expiresAt,
    counter: outcome.counter,
    solveMs: outcome.solveMs,
    powAttempts: outcome.attempts,
    uncertainty: [],
    warnings: outcome.warnings,
  }
  if (!outcome.ok || outcome.cookie === '') {
    return {
      ...base,
      status: 'unavailable',
      summary: `Mojeek login failed: ${outcome.error || 'no cookie was issued'}`,
    }
  }
  const valid = outcome.expiresAt !== '' ? `, valid until ${outcome.expiresAt}` : ''
  return {
    ...base,
    status: 'ok',
    summary:
      `Mojeek cookie issued${valid} (proof-of-work: counter ${outcome.counter} after ` +
      `${outcome.attempts} attempts in ${outcome.solveMs} ms). This engine authenticates with a cookie, ` +
      'not an API key: export it as DSH_NETWORK_MOJEEK_COOKIE for a standalone run. Inside dsh nothing ' +
      'has to be pasted — the persistent server solves the same proof-of-work on the first search and ' +
      'caches the cookie for ~30 days.',
  }
}

export interface RunContext {
  /** Shared result cache (only present in server mode). */
  cache?: ResultCache
  /** Per-invoke env snapshot overriding `process.env` for this run. */
  env?: NodeJS.ProcessEnv
  /**
   * Mojeek's cookie cache (only present in server mode). Absent for a
   * one-shot CLI run, which then needs an explicit cookie — see
   * `runMojeekLogin`.
   */
  mojeekSession?: MojeekSession
}

/**
 * Run exactly one job from argv and return the structured envelope — the
 * shared core behind both the single-shot CLI (`main`) and the persistent
 * server (`POST /invoke`).
 */
export async function runOnce(argv: string[], ctx?: RunContext): Promise<Envelope> {
  const started = Date.now()
  const flags = parseFlags(argv)
  if (flags.showHelp) {
    return { ok: true, results: [], elapsedMs: 0, help: helpText() }
  }
  const config = loadConfig(ctx?.env ?? process.env)
  let entry: Entry
  if (flags.mode === 'search') entry = await runSearch(flags, config, ctx)
  else if (flags.mode === 'fetch') entry = await runFetch_(flags, config, ctx?.cache)
  else if (flags.mode === 'http') entry = await runHttp(flags, config, ctx?.cache)
  else if (flags.mode === 'sitemap') entry = await runSitemap(flags)
  // No cache argument: see runDownload's header.
  else if (flags.mode === 'download') entry = await runDownload(flags, config)
  else if (flags.mode === 'doctor') entry = await doctor(config, ctx?.env ?? process.env)
  else if (flags.mode === 'mojeek-login') entry = await runMojeekLogin(flags, config)
  else entry = await runFetch_(flags, config, ctx?.cache)

  return {
    ok: entry.status === 'ok',
    results: [entry],
    elapsedMs: Date.now() - started,
  }
}

function failedEnvelope(error: unknown): Envelope {
  return {
    ok: false,
    results: [
      {
        kind: 'search',
        engine: 'cli',
        status: 'unavailable',
        summary: (error as Error).message ?? 'unknown error',
        items: [],
        uncertainty: [],
        warnings: [],
        attempts: [{ engine: 'cli', error: (error as Error).message ?? String(error) }],
      } as SearchEntry,
    ],
    elapsedMs: 0,
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2))
  if (flags.showHelp) {
    process.stdout.write(helpText() + '\n')
    return
  }
  if (flags.mode === 'server') {
    // Dynamic import avoids a static import cycle (server.ts imports runOnce
    // from this module).
    const { startServer } = await import('./server.ts')
    await startServer({ port: flags.serverPort, stdinWatch: true })
    return
  }
  const envelope = await runOnce(process.argv.slice(2))
  process.stdout.write(JSON.stringify(envelope) + '\n')
}

main().catch((error) => {
  process.stdout.write(JSON.stringify(failedEnvelope(error)) + '\n')
  process.exit(2)
})

// dsh-opencode-go-quota — Host half (persistent profile plugin).
// Runs in the DSH host process: GET/POST /ocg-quota/usage resolves the
// OpenCode Go API key the way DSH itself does — the provider's `apiKeyEnv` in
// the profile patch, looked up in `$DSH_HOME/.credentials.yaml` (falling back to
// `$DSH_HOME/.env`, then the opencode CLI's ~/.local/share/opencode/auth.json)
// — calls the official usage endpoint https://opencode.ai/zen/go/v1/usage
// through a `node -` child (Node's own fetch/TLS, script on stdin so no shell
// quoting is involved), and returns the 5-hour / weekly / monthly windows with
// percent and reset time. The resolved key reaches the child through its
// environment, never through the script text or a temp file.
//
// The quota is ALSO surfaced to the agent as a dynamic systemPrompt section
// (Codex-CLI style): below the warn tier nothing is injected (zero prompt
// cost, stable prefix for cache hits); at/above it the warning is announced
// ONCE per tier — 60% warn, 80% critical, then one escalation per 2% past
// 90% — so the model proactively warns the user and suggests a pause point
// until the window resets, without repeating the same text every request.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildUsageSection, percentOf, usageTier, announceTier } from './usage-text.js'

export const name = 'dsh-opencode-go-quota'
export const inject = ['webServer', 'shell', 'systemPrompt']

// Child script: read the key locally, then call the official usage endpoint.
const SCRIPT = [
  'const os = require("os");',
  'const fs = require("fs");',
  'const path = require("path");',
  '(async () => {',
  '  try {',
  '    const authPath = path.join(os.homedir(), ".local", "share", "opencode", "auth.json");',
  '    // Key resolution (kept in sync with parseOpenCodeGoAuth below):',
  '    // OPENCODE_GO_API_KEY env wins; auth.json is BOM-tolerant and its',
  '    // failure modes (missing / unparseable / no key) are distinguished.',
  '    // The host resolves the key from DSH\'s own provider credentials and hands',
  '    // it over as OCG_QUOTA_KEY; the rest keeps the child usable standalone.',
  '    let key = process.env.OCG_QUOTA_KEY || process.env.OPENCODE_GO_API_KEY || null;',
  '    let missing = "no host key, OPENCODE_GO_API_KEY unset";',
  '    if (!key) {',
  '      let raw = null;',
  '      try { raw = fs.readFileSync(authPath, "utf8"); } catch (e) {}',
  '      if (raw === null) { missing = "auth.json unreadable at " + authPath; }',
  '      else {',
  '        let auth = null;',
  '        try { auth = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch (e) { missing = "auth.json parse failed at " + authPath; }',
  '        if (auth !== null) {',
  '          const entry = auth["opencode-go"];',
  '          key = entry ? entry.key : null;',
  '          if (!key) missing = "no opencode-go key in auth.json";',
  '        }',
  '      }',
  '    }',
  '    if (!key) { console.log(JSON.stringify({ ok: false, error: "opencode-go key not found (" + missing + "): configure OpenCode as a DSH model provider so its apiKeyEnv resolves in $DSH_HOME/.credentials.yaml, or set OPENCODE_GO_API_KEY, or run `opencode auth login`" })); return; }',
  '    if (typeof fetch !== "function") { console.log(JSON.stringify({ ok: false, error: "fetch unavailable in this node" })); return; }',
  '    const res = await fetch("https://opencode.ai/zen/go/v1/usage", {',
  '      headers: { Authorization: "Bearer " + key, Accept: "application/json" },',
  '      signal: AbortSignal.timeout(15000)',
  '    });',
  '    const text = await res.text();',
  '    let body = null;',
  '    try { body = JSON.parse(text); } catch (e) {}',
  '    console.log(JSON.stringify({ ok: true, status: res.status, body: body }));',
  '  } catch (e) {',
  '    console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));',
  '  }',
  '})();',
].join('\n')

/** Default usage cache TTL (ms); config.cacheTtl (seconds) overrides it. */
const DEFAULT_CACHE_TTL_MS = 60 * 1000
/** Default error-payload cache TTL (ms); config.errorCacheTtl (seconds) overrides it. */
const DEFAULT_ERROR_CACHE_TTL_MS = 5 * 1000

/**
 * Parse an auth.json text for the opencode-go key. BOM-tolerant and
 * failure-distinguishing; kept in sync with the child SCRIPT's inline logic.
 * @param text - raw auth.json content (may carry a UTF-8 BOM).
 * @returns the key, or null when missing / unparseable / empty.
 */
export function parseOpenCodeGoAuth(text) {
  try {
    const auth = JSON.parse(text.replace(/^\uFEFF/, ''))
    const entry = auth && auth['opencode-go']
    return entry && typeof entry.key === 'string' && entry.key ? entry.key : null
  } catch {
    return null
  }
}

/** Sandbox-unavailable signatures surfaced by the host shell seam. */
const SANDBOX_FAILURE_RE = /windows-acl-run|no sandbox backend is usable|sandbox mode .* requested/i
/**
 * Human hint replacing raw sandbox errors in the UI payload. The Windows ACL
 * runner refuses a workspace root that contains the system TEMP directory; the
 * remedy is identical under `dsh web` and under the Desktop app (whose host
 * workspace root is its own profile directory), so the hint names that one
 * edit instead of assuming a CLI launch directory.
 */
const SANDBOX_HINT = '宿主沙箱不可用（Windows ACL 要求 workspace 目录不含系统 TEMP）：请在 ~/.dsh/profiles/<profile>/cordis.patch.yml 中把 sandbox-policy.workspaceRoot 固定为该 workspace 目录后重启 DSH'
/**
 * Actionable hint for an expired OpenCode Go key. The usage endpoint answers
 * 401 with `{ error: { code: 'api_key_expired', ... } }`; that code is the only
 * signal distinguishing "rotate the key" from a transient auth failure, and
 * upstream states that signing in again does NOT renew it — the user must mint
 * a new key in the Console and replace the stored one.
 */
const EXPIRED_KEY_HINT = 'OpenCode Go 密钥已过期（api_key_expired）：请到 https://opencode.ai/console 重新生成 API Key，替换 ~/.local/share/opencode/auth.json 中的 opencode-go.key（或设置环境变量 OPENCODE_GO_API_KEY），然后重启 DSH'
/**
 * Extract the upstream error `code`/`message` from a usage response body. The
 * endpoint has two documented-in-the-wild shapes — `{ error: { code, message } }`
 * and `{ type: 'error', error: { type, message } }` — and both carry `message`.
 * @param body - parsed usage response body, possibly null or malformed.
 * @returns the upstream code ('' when absent) and message ('' when absent).
 */
function upstreamAuthError(body) {
  const err = body && typeof body === 'object' ? body.error : null
  if (!err || typeof err !== 'object') return { code: '', message: '' }
  return {
    code: typeof err.code === 'string' ? err.code : '',
    message: typeof err.message === 'string' ? err.message : '',
  }
}

/**
 * Env var DSH providers conventionally bind the OpenCode key to. A profile may
 * name it anything (that is what `apiKeyEnv` is for), so this is the fallback,
 * not the contract.
 */
const KEY_ENV = 'OPENCODE_GO_API_KEY'
/** Child handoff var: the host resolves the key; the child never guesses. */
export const CHILD_KEY_ENV = 'OCG_QUOTA_KEY'
/** Resolved-key cache window — short enough to notice a rotated key. */
const KEY_CACHE_TTL_MS = 30 * 1000
/** Last resolution: `{ dshHome, at, value }`, keyed by harness home so an
 * overridden `dshHome` (tests, multi-profile setups) never reuses another
 * home's key. */
let keyCache = null

/**
 * Strip one layer of surrounding YAML quotes and a trailing unquoted comment.
 * @param value - a scalar as it appears on the right of a `key:` line.
 * @returns the scalar without quotes or comment.
 */
function yamlScalar(value) {
  const trimmed = String(value).trim()
  const quoted = (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  if (quoted) return trimmed.slice(1, -1)
  const hash = trimmed.search(/\s#/)
  return hash >= 0 ? trimmed.slice(0, hash).trim() : trimmed
}

/**
 * Parse the `refs:` scalars from a credentials document. DSH keeps
 * `$DSH_HOME/.credentials.yaml` to nothing but credentials — `refs` (name →
 * secret) followed by `records` — so a line-oriented read is enough and avoids
 * pulling a YAML parser into the plugin.
 * @param text - raw credentials document.
 * @returns name → secret for every non-empty ref.
 */
export function parseCredentialRefs(text) {
  const refs = {}
  let inRefs = false
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    const body = line.trim()
    if (body === '' || body.startsWith('#')) continue
    if (!inRefs) {
      if (/^refs:\s*$/.test(line)) inRefs = true
      continue
    }
    if (!/^\s/.test(line)) break
    const match = /^\s+([A-Za-z0-9_.-]+):\s*(.+)$/.exec(line)
    if (match === null) continue
    const value = yamlScalar(match[2])
    if (value !== '' && value !== '~' && value !== 'null') refs[match[1]] = value
  }
  return refs
}

/**
 * Find every provider block in a profile patch that carries provider-level keys
 * (`apiKeyEnv` / `apiKey` / `baseURL` / `api`). Blocks are read line-oriented:
 * only keys at a block's minimum child indent count, so a container such as
 * `providers:` never masquerades as a provider.
 * @param text - a `cordis.patch.yml` document.
 * @returns one `{ name, apiKeyEnv, apiKey, baseURL }` entry per provider.
 */
export function parseProviders(text) {
  const providers = []
  const lines = String(text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)([A-Za-z0-9_.-]+):\s*$/.exec(lines[i])
    if (head === null) continue
    const indent = head[1].length
    const children = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (line.trim() === '') continue
      const childIndent = /^\s*/.exec(line)[0].length
      if (childIndent <= indent) break
      children.push({ indent: childIndent, text: line })
    }
    if (children.length === 0) continue
    const minIndent = Math.min(...children.map((child) => child.indent))
    const direct = children.filter((child) => child.indent === minIndent)
    let apiKeyEnv = ''
    let apiKey = ''
    let baseURL = ''
    for (const child of direct) {
      const env = /^\s*apiKeyEnv:\s*(.+)$/.exec(child.text)
      if (env !== null) apiKeyEnv = yamlScalar(env[1])
      const inline = /^\s*apiKey:\s*(.+)$/.exec(child.text)
      if (inline !== null) apiKey = yamlScalar(inline[1])
      const base = /^\s*baseURL:\s*(.+)$/.exec(child.text)
      if (base !== null) baseURL = yamlScalar(base[1])
    }
    if (apiKeyEnv === '' && apiKey === '' && baseURL === '') continue
    providers.push({ name: head[2], apiKeyEnv, apiKey, baseURL })
  }
  return providers
}

/**
 * Whether a provider block is an OpenCode one. The provider id is chosen by the
 * user, so match the name when it says so and otherwise the endpoint: a custom
 * provider pointing at opencode.ai is the same subscription under another name.
 * @param provider - one entry from {@link parseProviders}.
 * @returns true when the provider serves OpenCode.
 */
export function isOpenCodeProvider(provider) {
  if (/opencode/i.test(provider.name)) return true
  try {
    const host = new URL(provider.baseURL).hostname
    return host === 'opencode.ai' || host.endsWith('.opencode.ai')
  } catch {
    return false
  }
}

/**
 * OpenCode providers declared in a profile patch, with the credential name each
 * one references.
 * @param text - a `cordis.patch.yml` document.
 * @returns one `{ name, apiKeyEnv, apiKey, baseURL }` entry per OpenCode provider.
 */
export function parseOpenCodeProviders(text) {
  return parseProviders(text).filter(isOpenCodeProvider)
}

/**
 * The provider the default agent model uses, i.e. the one whose key DSH is
 * actually spending. Read as the first `provider:` scalar in the document.
 * @param text - a `cordis.patch.yml` document.
 * @returns the provider id, or '' when the document does not pin one.
 */
export function parseDefaultProvider(text) {
  const match = /^\s*provider:\s*([A-Za-z0-9_.-]+)\s*$/m.exec(String(text))
  return match === null ? '' : match[1]
}

/**
 * Parse `KEY=VALUE` lines from a dotenv document (`$DSH_HOME/.env`). DSH treats
 * that file as a read-only credential fallback layer.
 * @param text - raw dotenv content.
 * @returns name → value.
 */
export function parseDotEnv(text) {
  const out = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match === null) continue
    out[match[1]] = yamlScalar(match[2])
  }
  return out
}

/**
 * Resolve the OpenCode Go key exactly where DSH keeps it, so a user who already
 * configured OpenCode as a model provider needs no extra setup:
 *
 * 1. `OPENCODE_GO_API_KEY` in the environment,
 * 2. the OpenCode provider's `apiKeyEnv` (from any profile patch) looked up in
 *    `$DSH_HOME/.credentials.yaml`, then `$DSH_HOME/.env`,
 * 3. an inline `apiKey` in that provider block,
 * 4. the opencode CLI store `~/.local/share/opencode/auth.json`.
 *
 * Every source is injectable so tests never touch the real machine.
 * @param options - overrides for env, harness home and file reads.
 * @returns the key ('' when nothing resolved) and the source it came from.
 */
export function resolveOpenCodeKey(options = {}) {
  const env = options.env === undefined ? process.env : options.env
  const readFile = options.readFile === undefined ? (file) => fs.readFileSync(file, 'utf8') : options.readFile
  const listProfiles = options.listProfiles === undefined
    ? (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : options.listProfiles
  const home = options.home === undefined ? os.homedir() : options.home
  const dshHome = options.dshHome === undefined
    ? (env.DSH_HOME || path.join(home, '.dsh'))
    : options.dshHome

  if (env[KEY_ENV]) return { key: env[KEY_ENV], source: 'env:' + KEY_ENV }

  const bound = []
  let preferredBinding = ''
  let inline = ''
  const patches = [path.join(dshHome, 'cordis.patch.yml')]
  try {
    for (const profile of listProfiles(path.join(dshHome, 'profiles'))) {
      patches.push(path.join(dshHome, 'profiles', profile, 'cordis.patch.yml'))
    }
  } catch {
    // No profiles directory: the harness home may not exist on a fresh install.
  }
  for (const file of patches) {
    let text = ''
    try {
      text = readFile(file)
    } catch {
      continue
    }
    const preferred = parseDefaultProvider(text)
    for (const provider of parseOpenCodeProviders(text)) {
      if (provider.apiKey !== '') inline = inline === '' ? provider.apiKey : inline
      if (provider.apiKeyEnv === '') continue
      if (!bound.includes(provider.apiKeyEnv)) bound.push(provider.apiKeyEnv)
      // The provider the default model actually spends from wins among bindings.
      if (provider.name === preferred && preferredBinding === '') preferredBinding = provider.apiKeyEnv
    }
  }
  const names = []
  for (const name of [preferredBinding, ...bound, KEY_ENV]) {
    if (name !== '' && !names.includes(name)) names.push(name)
  }

  let refs = {}
  try {
    refs = parseCredentialRefs(readFile(path.join(dshHome, '.credentials.yaml')))
  } catch {
    // Credentials document absent: fall through to the remaining sources.
  }
  for (const name of names) {
    if (refs[name]) return { key: refs[name], source: 'dsh-credentials:' + name }
  }

  let dotenv = {}
  try {
    dotenv = parseDotEnv(readFile(path.join(dshHome, '.env')))
  } catch {
    // No .env fallback layer.
  }
  for (const name of names) {
    if (dotenv[name]) return { key: dotenv[name], source: 'dsh-env:' + name }
  }

  if (inline !== '') return { key: inline, source: 'dsh-profile:inline' }

  try {
    const auth = JSON.parse(readFile(path.join(home, '.local', 'share', 'opencode', 'auth.json')).replace(/^\uFEFF/, ''))
    const key = auth && auth['opencode-go'] ? auth['opencode-go'].key : null
    if (typeof key === 'string' && key !== '') return { key, source: 'opencode-cli' }
  } catch {
    // No opencode CLI install: nothing left to try.
  }
  return { key: '', source: '' }
}

/**
 * Cached {@link resolveOpenCodeKey}; the credentials document is watched by DSH
 * itself, so a short window is enough to pick up a rotated key.
 * @param dshHome - harness home override, `undefined` for the resolved default.
 * @returns the cached or freshly resolved `{ key, source }`.
 */
function resolveKeyCached(dshHome) {
  const now = Date.now()
  if (keyCache !== null && keyCache.dshHome === dshHome && now - keyCache.at < KEY_CACHE_TTL_MS) return keyCache.value
  const value = resolveOpenCodeKey(dshHome === undefined ? {} : { dshHome })
  keyCache = { dshHome, value, at: now }
  return value
}

/**
 * Drop the cached key so the next read sees a rotation. Called after an auth
 * rejection: the user may have just stored a new key in DSH.
 */
function forgetKey() {
  keyCache = null
}

/**
 * Build the child spec, handing the resolved key over in the environment. Hosts
 * that refuse an `env` override fall back to the child's own sources rather
 * than failing the poll.
 * @param shell - the injected shell executor.
 * @param key - resolved key, '' when nothing was found.
 * @returns a spec produced by `shell.resolve`.
 */
function resolveSpec(shell, key) {
  const request = { command: 'node -', stdin: SCRIPT, timeoutMs: 20000, stdoutMaxBytes: 20000 }
  if (key === '') return shell.resolve(request)
  try {
    return shell.resolve({ ...request, env: { [CHILD_KEY_ENV]: key } })
  } catch {
    return shell.resolve(request)
  }
}

/**
 * Run one resolved spec on the injected shell executor.
 *
 * DSH 0.2 (the runtime the Desktop app ships) replaced
 * `ShellExecutor.run(spec)` with `execute(spec)`, which resolves with a
 * process handle whose `result()` carries the settled run result; 0.1.x
 * exposed only `run(spec)` itself. Awaiting whichever the host provides keeps
 * one plugin build working on both generations.
 * @param shell - the injected `ctx.shell` executor.
 * @param spec - a spec produced by `shell.resolve`.
 * @returns the settled `{ exitCode, stdout: { text }, stderr: { text } }`.
 */
async function runSpec(shell, spec) {
  if (typeof shell.execute === 'function') {
    const handle = await shell.execute(spec)
    return await handle.result()
  }
  return await shell.run(spec)
}

function num(v) {
  if (typeof v === 'number') return v
  if (typeof v === 'string') {
    const n = parseFloat(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function str(v) {
  return typeof v === 'string' ? v : null
}

function readBody(req, cap = 4096) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > cap) {
        // Drain the rest of the body instead of destroying the socket: a
        // destroy() would cut the connection before the 400 response below
        // could flush, so the caller would see ECONNRESET instead of 400.
        req.resume()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

export function apply(ctx, config = {}) {
  const shell = ctx.shell
  /** Harness home override (config `dshHome`); unset means DSH_HOME / ~/.dsh. */
  const dshHome = typeof config.dshHome === 'string' && config.dshHome !== '' ? config.dshHome : undefined
  /** Tier thresholds (percent); cordis.yml config overrides. */
  const warnAt = Number(config.warnAt) > 0 ? Number(config.warnAt) : 60
  const criticalAt = Number(config.criticalAt) > 0 ? Number(config.criticalAt) : 80
  const escalateFrom = Number(config.escalateFrom) > 0 ? Number(config.escalateFrom) : 90
  const escalateStep = Number(config.escalateStep) > 0 ? Number(config.escalateStep) : 2
  /** Ring-alert thresholds for weekly/monthly (UI only — never injected into prompts). */
  const weeklyWarnAt = Number(config.weeklyWarnAt) > 0 ? Number(config.weeklyWarnAt) : 90
  const monthlyWarnAt = Number(config.monthlyWarnAt) > 0 ? Number(config.monthlyWarnAt) : 95
  /** Usage cache TTL in ms (config.cacheTtl in seconds, default 60). */
  const cacheTtlMs = Number(config.cacheTtl) > 0 ? Number(config.cacheTtl) * 1000 : DEFAULT_CACHE_TTL_MS
  /** Error-payload cache TTL in ms (config.errorCacheTtl in seconds, default 5). */
  const errorCacheTtlMs = Number(config.errorCacheTtl) > 0 ? Number(config.errorCacheTtl) * 1000 : DEFAULT_ERROR_CACHE_TTL_MS
  const tierCfg = { warnAt, criticalAt, escalateFrom, escalateStep }
  if (!(warnAt < criticalAt && criticalAt < escalateFrom)) {
    // Nonsensical tiers silently flatten the ladder (e.g. warnAt>=criticalAt
    // never reaches the warn tier) — surface it instead of misbehaving.
    console.warn('[dsh-opencode-go-quota] inconsistent tier config (expected warnAt < criticalAt < escalateFrom): warnAt=' + warnAt + ', criticalAt=' + criticalAt + ', escalateFrom=' + escalateFrom)
  }
  /**
   * Last announced warning tier (one announcement per tier, reset when a
   * window reset drops usage below the warn tier). Global across sessions by
   * design: the quota is a shared resource, and the high-water mark also
   * suppresses re-announcement while usage oscillates inside a tier band.
   */
  let announcedTier = 0
  let cache = null
  let cacheAt = 0
  /** Effective TTL of the current cache entry (errors expire sooner). */
  let cacheTtl = cacheTtlMs
  /** In-flight usage fetch, shared by the route handler and the prompt refresh. */
  let inflight = null

  async function fetchUsage() {
    let spec
    try {
      spec = resolveSpec(shell, resolveKeyCached(dshHome).key)
    } catch (e) {
      return { ok: false, error: 'shell.resolve failed: ' + String((e && e.message) || e) }
    }
    let result
    try {
      result = await runSpec(shell, spec)
    } catch (e) {
      const msg = String((e && e.message) || e)
      // The host shell seam reports sandbox-unavailable failures (e.g.
      // windows-acl-run) with a long developer-facing message; the plugin's
      // UI shows this error verbatim, so map it to an actionable hint.
      if (SANDBOX_FAILURE_RE.test(msg)) return { ok: false, error: SANDBOX_HINT }
      return { ok: false, error: 'shell.run failed: ' + msg }
    }
    if (result.exitCode !== 0) {
      const errText = result.stderr ? result.stderr.text : ''
      if (SANDBOX_FAILURE_RE.test(errText)) return { ok: false, error: SANDBOX_HINT }
      return { ok: false, error: 'node exited ' + result.exitCode + ': ' + (errText || 'no stderr') }
    }
    const text = result.stdout ? result.stdout.text : ''
    let parsed = null
    try { parsed = JSON.parse(text.trim()) } catch (e) {}
    if (!parsed || parsed.ok !== true) {
      return { ok: false, error: (parsed && parsed.error) || 'unparseable child output' }
    }
    if (parsed.status === 404) {
      return { ok: false, error: 'usage endpoint not deployed yet (HTTP 404)' }
    }
    if (parsed.status === 401 || parsed.status === 403) {
      // A rejection may mean the user just rotated the key in DSH, so drop the
      // resolved-key cache and let the next poll read the store again.
      forgetKey()
      const upstream = upstreamAuthError(parsed.body)
      // Expired keys are a distinct, self-serve state: surface the remedy rather
      // than a bare "rejected", which reads like a plugin bug.
      if (upstream.code === 'api_key_expired') return { ok: false, error: EXPIRED_KEY_HINT }
      const suffix = upstream.message ? '（' + upstream.message + '）' : ''
      return { ok: false, error: 'OpenCode Go key rejected (HTTP ' + parsed.status + ')' + suffix }
    }
    if (parsed.status < 200 || parsed.status >= 300) {
      const upstream = upstreamAuthError(parsed.body)
      return { ok: false, error: 'HTTP ' + parsed.status + (upstream.message ? '（' + upstream.message + '）' : '') }
    }
    const usage = parsed.body && parsed.body.usage
    if (!usage) {
      return { ok: false, error: 'unexpected response shape' }
    }
    return {
      ok: true,
      windows: [
        { key: 'rolling', letter: '5', label: '5小时', percent: num(usage.rolling && usage.rolling.percent), resetsAt: str(usage.rolling && usage.rolling.resetsAt) },
        { key: 'weekly', letter: 'W', label: '周', percent: num(usage.weekly && usage.weekly.percent), resetsAt: str(usage.weekly && usage.weekly.resetsAt) },
        { key: 'monthly', letter: 'M', label: '月', percent: num(usage.monthly && usage.monthly.percent), resetsAt: str(usage.monthly && usage.monthly.resetsAt) },
      ],
      thresholds: { warnAt, criticalAt, escalateFrom, escalateStep, weeklyWarnAt, monthlyWarnAt },
    }
  }

  async function getUsage(force) {
    if (!force && cache && Date.now() - cacheAt < cacheTtl) return cache
    if (inflight) return inflight
    inflight = (async () => {
      const fresh = await fetchUsage()
      if (fresh.ok !== true) {
        console.error('[dsh-opencode-go-quota] usage fetch failed:', fresh.error)
      }
      const payload = Object.assign({ fetchedAt: Date.now() }, fresh)
      cache = payload
      cacheAt = Date.now()
      // Failures expire fast (5s default) so a recovered endpoint shows up
      // quickly; success keeps the configured cacheTtl.
      cacheTtl = fresh.ok === true ? cacheTtlMs : errorCacheTtlMs
      return payload
    })()
    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  /**
   * Background refresh when the cache is missing or older than the TTL.
   * Called from the prompt section provider, so quota awareness does not
   * depend on the browser poll reaching the route (headless/API sessions).
   * Concurrent callers share the in-flight fetch via {@link inflight}.
   */
  function refreshIfStale() {
    if (cache && Date.now() - cacheAt < cacheTtl) return
    void getUsage(false).catch(() => {})
  }

  const handler = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.writeHead(405)
      res.end()
      return
    }
    let url
    try { url = new URL(req.url ?? '/', 'http://x') } catch (e) { url = null }
    if (!url || url.pathname !== '/ocg-quota/usage') {
      res.writeHead(404)
      res.end()
      return
    }
    let force = false
    if (req.method === 'POST') {
      const raw = await readBody(req)
      if (raw === null) {
        res.writeHead(400)
        res.end()
        return
      }
      try { force = JSON.parse(raw).refresh === true } catch (e) { force = false }
    }
    let payload
    try {
      payload = await getUsage(force)
    } catch (e) {
      console.error('[dsh-opencode-go-quota] usage request failed:', e)
      payload = { ok: false, error: String((e && e.message) || e), fetchedAt: Date.now() }
    }
    const body = JSON.stringify(payload)
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' })
    res.end(body)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/ocg-quota',
    handler,
  }), 'dsh-opencode-go-quota: /ocg-quota routes')

  // Dynamic prompt injection, gated by the one-announcement-per-tier policy:
  // below warnAt → empty (zero prompt cost, stable prefix for cache hits);
  // entering a new tier → render the status + that tier's warning ONCE;
  // same tier afterwards → empty again; window reset (tier 0) clears the
  // memory so the next climb re-announces.
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'plugin:ocg-quota',
    order: 210,
    text: () => {
      // No usable data (never fetched, or the fetch failed): stay silent and
      // KEEP the announcement memory — a transient failure must not reset it
      // (otherwise the tier is re-announced after recovery). A background
      // refresh keeps the prompt feature independent of the browser poll.
      const pct = percentOf(cache)
      if (pct == null) {
        refreshIfStale()
        return ''
      }
      const tier = usageTier(pct, tierCfg)
      const next = announceTier(tier, announcedTier)
      if (next === announcedTier) return ''
      announcedTier = next
      return next === 0 ? '' : buildUsageSection(cache, next, tierCfg)
    },
  }), 'dsh-opencode-go-quota: dynamic usage section')
}

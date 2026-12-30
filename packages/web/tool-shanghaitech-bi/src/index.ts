/**
 * ShanghaiTech BI plugin: CAS SSO login + personal portrait tools with global
 * session state. Auto-logs in from `~/.dsh/bi-credentials.json` at plugin load.
 * @module @deepseek-ai/dsh-tool-shanghaitech-bi
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { watch } from 'node:fs'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-shanghaitech-bi'

/** Services required by the BI tool suite. */
export const inject = ['tools', 'systemPrompt', 'agents']

/** Default cooperative tool-call timeout budget (ms). */
export const DEFAULT_BI_TOOL_TIMEOUT_MS = 60_000

/** Plugin config: base URLs, enabled tools, and timeout budgets. */
export interface Config {
  /** ShanghaiTech BI base URL. */
  biBaseURL?: string
  /** ShanghaiTech CAS base URL. */
  casBaseURL?: string
  /** Enable `bi_cas_login`. Defaults to true. */
  casLogin?: boolean
  /** Enable `bi_portrait`. Defaults to true. */
  portrait?: boolean
  /** Enable `bi_search_teacher`. Defaults to true. */
  searchTeacher?: boolean
  /** Auto-login from the credentials file at plugin load. Defaults to true. */
  autoLogin?: boolean
  /** Cooperative timeout budget (ms). Defaults to 60000. */
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  biBaseURL: z.string().default('https://bi.shanghaitech.edu.cn'),
  casBaseURL: z.string().default('https://ids.shanghaitech.edu.cn/authserver'),
  casLogin: z.boolean().default(true),
  portrait: z.boolean().default(true),
  searchTeacher: z.boolean().default(true),
  autoLogin: z.boolean().default(true),
  timeoutMs: z.number().default(DEFAULT_BI_TOOL_TIMEOUT_MS),
})

type ResolvedConfig = Required<Config>

/** Path of the persisted BI credentials file. */
const CREDENTIALS_PATH = join(process.env.DSH_HOME ?? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'ShanghaiTech AI', 'dsh-home'), 'bi-credentials.json')

/** Path of the GenAI platform JWT captured by the desktop login window. */
const GENAI_TOKEN_PATH = join(process.env.DSH_HOME ?? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'ShanghaiTech AI', 'dsh-home'), 'genai-token.json')
/** GenAI management API base (cookie-authenticated JSON endpoints). */
const GENAI_BASE = 'https://genai.shanghaitech.edu.cn'
/** GenAI OpenAI-compatible chat endpoint handed to the provider route. */
const GENAI_API_BASE = 'https://genaiapi.shanghaitech.edu.cn/api/v1/start'
/** Manifest of already-provisioned routes (masked keys) to skip redundant writes. */
const GENAI_PROVIDERS_PATH = join(process.env.DSH_HOME ?? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'ShanghaiTech AI', 'dsh-home'), 'genai-providers.json')
/** Path of the persisted BI cookies file (written by the welcome window after CAS login). */
const COOKIES_PATH = join(process.env.DSH_HOME ?? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'ShanghaiTech AI', 'dsh-home'), 'bi-cookies.json')

// ---------------------------------------------------------------------------
// Global session (one per Host process, shared by all Agents)
// ---------------------------------------------------------------------------

interface StoredCookie {
  name: string
  value: string
  domain: string
  path: string
}

interface BiSession {
  cookies: StoredCookie[]
  userName?: string | undefined
  userId?: string | undefined
  userType?: 'teacher' | 'student' | 'unknown' | undefined
}

/** Single global session for the whole DSH Host. */
const session: BiSession = { cookies: [] }

/** Serialize cookies into a Cookie header fragment (BI domain only, deduped by name). */
function cookieHeader(s: BiSession): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const c of s.cookies) {
    if (c.domain !== '' && !c.domain.includes('bi.shanghaitech.edu.cn')) continue
    if (seen.has(c.name)) continue
    seen.add(c.name)
    parts.push(`${c.name}=${c.value}`)
  }
  return parts.join('; ')
}

/** Apply one Set-Cookie value into the session store. */
function applySetCookie(s: BiSession, raw: string, requestUrl: string): void {
  const parts = raw.split(';')
  const pair = parts[0]
  if (pair === undefined) return
  const eq = pair.indexOf('=')
  if (eq < 0) return
  const cookieName = pair.slice(0, eq).trim()
  const cookieValue = pair.slice(eq + 1).trim()
  let domain = ''
  let path = '/'
  for (const attr of parts.slice(1)) {
    const trimmed = attr.trim().toLowerCase()
    if (trimmed.startsWith('domain=')) domain = attr.slice(7).trim().replace(/^\./, '')
    else if (trimmed.startsWith('path=')) path = attr.slice(5).trim() || '/'
  }
  if (domain === '') {
    try { domain = new URL(requestUrl).hostname } catch { /* literal */ }
  }
  const existing = s.cookies.findIndex(c => c.name === cookieName && c.domain === domain)
  if (existing >= 0) {
    const entry = s.cookies[existing]
    if (entry !== undefined) s.cookies[existing] = { ...entry, value: cookieValue }
  } else {
    s.cookies.push({ name: cookieName, value: cookieValue, domain, path })
  }
}

/** Whether the session appears logged in (has the CAS/BI cookies). */
function isLoggedIn(s: BiSession): boolean {
  return s.cookies.some(c => c.name === '.ASPXAUTH') || s.cookies.some(c => c.name === 'CasCook')
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
const ACCEPT_LANG = 'zh-CN,zh;q=0.9,en;q=0.8'

/** Common fetch headers shared across BI requests. */
function baseHeaders(s: BiSession): Record<string, string> {
  return {
    'User-Agent': USER_AGENT,
    'Accept-Language': ACCEPT_LANG,
    Cookie: cookieHeader(s),
  }
}

/** Send a GET and absorb Set-Cookie headers into the session. */
async function biGet(s: BiSession, url: string, signal: AbortSignal): Promise<Response> {
  const res = await fetch(url, {
    headers: baseHeaders(s),
    signal,
    redirect: 'manual',
  })
  for (const raw of res.headers.getSetCookie()) applySetCookie(s, raw, url)
  return res
}

/** Send a form POST and absorb Set-Cookie headers into the session. */
async function biPostForm(s: BiSession, url: string, body: Record<string, string>, signal: AbortSignal): Promise<Response> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...baseHeaders(s), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
    signal,
    redirect: 'manual',
  })
  for (const raw of res.headers.getSetCookie()) applySetCookie(s, raw, url)
  return res
}

/** Follow 3xx redirects manually to keep cookies flowing. */
async function followRedirects(s: BiSession, res: Response, signal: AbortSignal, max = 8): Promise<Response> {
  let current = res
  for (let i = 0; i < max; i++) {
    const location = current.headers.get('location')
    if (location === null) return current
    const nextUrl = new URL(location, current.url).toString()
    current = await biGet(s, nextUrl, signal)
  }
  return current
}

// ---------------------------------------------------------------------------
// CAS login
// ---------------------------------------------------------------------------

const CAS_CHARS = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678'

function casRandom(length: number): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => CAS_CHARS[b % CAS_CHARS.length]).join('')
}

/** AES-128-CBC encrypt the CAS password the way the CAS web form does. */
async function encryptPassword(password: string, salt: string): Promise<string> {
  const keyData = new TextEncoder().encode(salt.slice(0, 16).padEnd(16, '\0'))
  const key = await crypto.subtle.importKey('raw', keyData, { name: 'AES-CBC' }, false, ['encrypt'])
  const raw = new TextEncoder().encode(casRandom(64) + password)
  const paddedLength = Math.ceil((raw.length + 1) / 16) * 16
  const padded = new Uint8Array(paddedLength)
  padded.set(raw)
  const padValue = paddedLength - raw.length
  padded.fill(padValue, raw.length)
  const iv = new TextEncoder().encode(casRandom(16))
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, padded)
  return btoa(String.fromCharCode(...new Uint8Array(encrypted)))
}

/** Attempt CAS login and return a structured result. */
async function casLogin(
  config: ResolvedConfig, s: BiSession, username: string, password: string, signal: AbortSignal,
): Promise<{ ok: boolean; error?: string | undefined }> {
  const casLoginUrl = `${config.casBaseURL}/login`
  const biService = `${config.biBaseURL}/ShenFenRenZheng/Index`
  const casUrl = `${casLoginUrl}?service=${encodeURIComponent(biService)}`
  const res = await biGet(s, casUrl, signal)
  if (!res.ok) return { ok: false, error: `CAS page HTTP ${res.status}` }
  const html = await res.text()
  const saltMatch = /id="pwdEncryptSalt"\s+value="([^"]*)"/.exec(html)
  const execMatch = /id="execution"\s+name="execution"\s+value="([^"]*)"/.exec(html)
  if (saltMatch === null || execMatch === null || saltMatch[1] === undefined || execMatch[1] === undefined) {
    return { ok: false, error: '无法从 CAS 页面提取登录参数' }
  }
  const encrypted = await encryptPassword(password, saltMatch[1])
  const postUrl = res.url !== '' ? res.url : casUrl
  const postRes = await biPostForm(s, postUrl, {
    username,
    password: encrypted,
    captcha: '',
    _eventId: 'submit',
    cllt: 'userNameLogin',
    dllt: 'generalLogin',
    lt: '',
    execution: execMatch[1],
    rmShown: '1',
  }, signal)
  if (postRes.status >= 300 && postRes.status < 400) {
    await followRedirects(s, postRes, signal)
  } else {
    await postRes.text()
  }
  if (!isLoggedIn(s)) {
    return { ok: false, error: '用户名或密码错误，或需要验证码' }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// BI data helpers
// ---------------------------------------------------------------------------

/** Unwrap the BI double-JSON envelope. */
function unwrapBiJson(text: string): unknown {
  const first = JSON.parse(text)
  if (typeof first === 'string') return JSON.parse(first)
  return first
}

/** Detect HTML error responses that mean "not logged in" or "no permission". */
function isHtmlError(text: string): boolean {
  return text.slice(0, 50).toLowerCase().includes('<!doctype')
}

interface TeacherEndpoint {
  path: string
  param: string
  title: string
  extra?: Record<string, string>
}

const TEACHER_ENDPOINTS: TeacherEndpoint[] = [
  { path: 'EchartsInterface/js_jsjj', param: 'teacherID', title: '教师基本信息' },
  { path: 'EchartsInterface/JS_KYCG', param: 'teacherID', title: '论文/专利按年分布' },
  { path: 'EchartsInterface/KYXM', param: 'TeacherID', title: '科研项目' },
  { path: 'EchartsInterface/KYJZL', param: 'teacherID', title: '科研竞争力' },
  { path: 'EchartsInterface/DSGZ', param: 'teacherID', title: '导师工作' },
  { path: 'EchartsInterface/DSGZZJ', param: 'teacherID', title: '导师在读学生' },
  { path: 'EchartsInterface/XMJF', param: 'teacherID', title: '项目经费' },
  { path: 'EchartsInterface/JSKY_CGCC', param: 'teacherID', title: '科研成果分布' },
  { path: 'EchartsInterface/JSKY_CGDBZLB', param: 'teacherID', title: '科研成果代表作' },
  { path: 'EchartsInterface/JSKY_XMQD', param: 'teacherID', title: '科研项目清单' },
  { path: 'EchartsInterface/JSKY_JXBKSKC', param: 'teacherID', title: '本科教学' },
  { path: 'EchartsInterface/JSKY_JXSBPY', param: 'teacherID', title: '硕博培养' },
  { path: 'EchartsInterface/JXQK', param: 'teacherID', title: '教学情况(本科)', extra: { Type: '01' } },
  { path: 'EchartsInterface/JXQK', param: 'teacherID', title: '教学情况(研究生)', extra: { Type: '02' } },
]

const STUDENT_ENDPOINTS: TeacherEndpoint[] = [
  { path: 'EchartsInterface/Studentportrayal_jcxx', param: 'dataId', title: '学生基础信息' },
  { path: 'EchartsInterface/Studentportrayal_xfqk', param: 'dataId', title: '消费情况' },
  { path: 'EchartsInterface/Studentportrayal_xyjd', param: 'dataId', title: '学业进度' },
  { path: 'EchartsInterface/Studentportrayal_kscj2', param: 'dataId', title: '考试成绩' },
  { path: 'EchartsInterface/Studentportrayal_kyqk', param: 'dataId', title: '科研情况' },
  { path: 'EchartsInterface/Studentportrayal_grsj', param: 'dataId', title: '个人事件时间线' },
]

const SKIP_NAMES = new Set([
  '综合校情', '智能决策', '数据中心', '个人中心', '退出登录', '登录系统',
  '统一身份', '认证平台', '个人主页', '切换语言', '中文', 'Eng', '管理',
  '教师', '学生', '校级', '院系', '首页',
])

/** Fetch one BI inner endpoint through the GetJson proxy. */
async function biGetJson(
  config: ResolvedConfig, s: BiSession, innerPath: string, signal: AbortSignal,
): Promise<unknown> {
  const proxyUrl = `${config.biBaseURL}/chart/GetJson?url=${encodeURIComponent('/' + innerPath)}`
  const res = await biGet(s, proxyUrl, signal)
  const text = await res.text()
  if (isHtmlError(text)) throw new Error('BI 返回 HTML（登录态失效或无权）')
  return unwrapBiJson(text)
}

/** Discover the current user's identity from the BI homepage HTML. */
interface DiscoverResult {
  ok: boolean
  error?: string | undefined
  name?: string | undefined
  teacherId?: string | undefined
  idType?: string | undefined
  /** True when the failure indicates the stored session is no longer valid. */
  expired?: boolean | undefined
}

async function discoverUser(config: ResolvedConfig, s: BiSession, signal: AbortSignal): Promise<DiscoverResult> {
  const url = `${config.biBaseURL}/Chart/GetPage`
  const res = await biGet(s, url, signal)
  if (res.status !== 200) return { ok: false, error: `HTTP ${res.status}`, expired: true }
  const html = await res.text()
  if (html.includes('Server Error')) return { ok: false, error: 'BI Server Error', expired: true }
  // A redirect to the CAS login page means the stored session is no longer valid.
  if (html.includes('authserver/login') || html.includes('ids.shanghaitech.edu.cn')) return { ok: false, error: 'BI 登录页返回，会话已过期', expired: true }
  let name: string | undefined
  let m = />([\u4e00-\u9fa5]{2,4})<\/span>\s*(?:<[^>]+>\s*)*管理/.exec(html)
  if (m?.[1] !== undefined) name = m[1]
  if (name === undefined) {
    m = /([\u4e00-\u9fa5]{2,4})\s*管理/.exec(html)
    if (m?.[1] !== undefined) name = m[1]
  }
  if (name === undefined) {
    for (const match of html.matchAll(/>([\u4e00-\u9fa5]{2,4})<\/span>/g)) {
      const candidate = match[1]
      if (candidate !== undefined && !SKIP_NAMES.has(candidate)) { name = candidate; break }
    }
  }
  if (name === undefined) return { ok: false, error: '无法识别用户名' }
  let tid: string | undefined
  // ShanghaiTech AI: the current user’s own ID is embedded in the page JS as
  // `if ("<userId>"=="4"||...)` (super-admin check). This is the most reliable
  // marker and can never be confused with nav links or the ICP footer number.
  const selfMarker = /"(\d{5,9})"\s*==\s*"4"/.exec(html)
  if (selfMarker?.[1] !== undefined) tid = selfMarker[1]
  // Fallback: look for dataId/teacherID near the user’s display name.
  if (tid === undefined && name !== undefined) {
    const idx = html.indexOf(name)
    if (idx >= 0) {
      const context = html.slice(Math.max(0, idx - 200), idx + 500)
      const nearMatch = /(?:dataId|teacherID)=(\d{5,9})/.exec(context)
      if (nearMatch?.[1] !== undefined) tid = nearMatch[1]
    }
  }
  // Last resort: a tagged ID anywhere (bare 6-digit matches removed to avoid
  // the ICP footer number 沪ICP备13001436号 being misread as a user ID).
  if (tid === undefined) {
    const tagged = /(?:dataId|teacherID)=(\d{5,9})/.exec(html)
    if (tagged?.[1] !== undefined) tid = tagged[1]
  }
  // 6-digit IDs are teacher employee IDs; longer ones are student IDs.
  const idType = tid === undefined ? undefined : tid.length === 6 ? 'teacher' : 'student'
  return { ok: true, name, teacherId: tid ?? '', idType }
}

interface SearchMatch {
  id: string
  name: string
}

/** Search BI for a teacher by name or employee ID. */
async function searchTeacher(config: ResolvedConfig, s: BiSession, keyword: string, signal: AbortSignal): Promise<SearchMatch[]> {
  const url = `${config.biBaseURL}/Echart/ChooseTeacher`
  const res = await biPostForm(s, url, {
    resultUrl: '/Chart/GetPage?id=35&id=35',
    dataId: keyword,
  }, signal)
  if (!res.ok) throw new Error(`ChooseTeacher HTTP ${res.status}`)
  const body = await res.text()
  const j = JSON.parse(body) as Record<string, unknown>
  if (typeof j.dataId === 'string' && j.dataId.length > 0) {
    return [{ id: j.dataId, name: keyword }]
  }
  if (typeof j.dataTable === 'string') {
    const rows = JSON.parse(j.dataTable) as Array<Record<string, unknown>>
    return rows.map(row => ({
      id: String(row.id ?? row.ID ?? row.dataId ?? ''),
      name: String(row.name ?? row.NAME ?? ''),
    })).filter(row => row.id.length > 0)
  }
  return []
}

/** Fetch a full portrait for a teacher or student ID. */
async function fetchPortrait(
  config: ResolvedConfig, s: BiSession, targetId: string, targetType: 'teacher' | 'student', signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const endpoints = targetType === 'teacher' ? TEACHER_ENDPOINTS : STUDENT_ENDPOINTS
  const result: Record<string, unknown> = {}
  for (const endpoint of endpoints) {
    const parts = [`${endpoint.path}?${endpoint.param}=${targetId}`]
    if (endpoint.extra !== undefined) {
      for (const [key, value] of Object.entries(endpoint.extra)) parts.push(`${key}=${value}`)
    }
    const inner = parts.join('&')
    try {
      const data = await biGetJson(config, s, inner, signal)
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
        const obj = data as Record<string, unknown>
        if (obj.result === 'failure' || 'message' in obj) {
          result[endpoint.title] = { status: 'denied' }
          continue
        }
      }
      if (data === '' || (Array.isArray(data) && data.length === 0) || data === null || data === undefined) {
        result[endpoint.title] = { status: 'empty' }
      } else {
        result[endpoint.title] = { status: 'ok', path: endpoint.path, data }
      }
    } catch (error) {
      result[endpoint.title] = { status: 'error', message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) }
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// Credentials file I/O
// ---------------------------------------------------------------------------

interface StoredCredentials {
  username: string
  password: string
}

/** Read the credentials file, or null if missing/unreadable. */
async function readCredentials(): Promise<StoredCredentials | null> {
  try {
    const text = await readFile(CREDENTIALS_PATH, 'utf8')
    const j = JSON.parse(text) as Partial<StoredCredentials>
    if (typeof j.username === 'string' && typeof j.password === 'string' && j.username.length > 0 && j.password.length > 0) {
      return { username: j.username, password: j.password }
    }
    return null
  } catch {
    return null
  }
}

/** Write the credentials file. */
async function writeCredentials(username: string, password: string): Promise<void> {
  const payload: StoredCredentials = { username, password }
  await writeFile(CREDENTIALS_PATH, JSON.stringify(payload, null, 2), 'utf8')
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Cookie file I/O (written by the welcome window after embedded CAS login)
// ---------------------------------------------------------------------------

/** Cookie names that are parsing artifacts or not needed by BI. */
const BAD_COOKIE_NAMES = new Set(['Max-Age', 'Path', 'HttpOnly', 'Secure'])

/** Read the cookies file and populate the global session (BI-domain cookies only). */
async function restoreFromCookieFile(): Promise<boolean> {
  try {
    const text = await readFile(COOKIES_PATH, 'utf8')
    const raw = JSON.parse(text) as StoredCookie[]
    if (!Array.isArray(raw)) return false
    const valid = raw.filter(c =>
      typeof c.name === 'string' && typeof c.value === 'string' &&
      c.name.length > 0 && c.value.length > 0 &&
      !BAD_COOKIE_NAMES.has(c.name) &&
      (c.domain === '' || c.domain.includes('bi.shanghaitech.edu.cn')),
    )
    if (valid.length === 0) return false
    session.cookies = valid
    return isLoggedIn(session)
  } catch {
    return false
  }
}

/** Delete the persisted cookie file (used when the stored session is found to be expired). */
async function deleteCookieFile(): Promise<void> {
  try { await unlink(COOKIES_PATH) } catch { /* already gone */ }
}

/** Append one diagnostic line to dsh-home/login-debug.log (best-effort). */
async function logDebug(line: string): Promise<void> {
  try {
    const path = join(process.env.DSH_HOME ?? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'ShanghaiTech AI', 'dsh-home'), 'login-debug.log')
    await writeFile(path, `${new Date().toISOString()} ${line}\n`, { flag: 'a' })
  } catch { /* logging is best-effort */ }
}

/**
 * Walk the GenAI OAuth flow with the current session cookies (which include
 * the CAS SSO ticket after a successful casLogin) and persist the JWT.
 */
async function genAiOAuth(s: BiSession): Promise<boolean> {
  const oauthUrl = 'https://ids.shanghaitech.edu.cn/authserver/oauth2.0/authorize?response_type=code'
    + `&redirect_uri=${encodeURIComponent('https://genai.shanghaitech.edu.cn/htk/oauth/callback')}`
    + '&client_id=1220420163271622656'
  try {
    let currentUrl = oauthUrl
    for (let hop = 0; hop < 10; hop++) {
      const res = await biGet(s, currentUrl, new AbortController().signal)
      const location = res.headers.get('location')
      if (location === null) {
        await logDebug(`genai-oauth: no more redirects, final=${currentUrl.slice(0, 120)}`)
        return false
      }
      const nextUrl = new URL(location, currentUrl).toString()
      const match = /[?&]token=([^&#]+)/.exec(nextUrl)
      if (match?.[1] !== undefined) {
        await writeFile(GENAI_TOKEN_PATH, JSON.stringify({ token: match[1] }, null, 2), 'utf8')
        await logDebug('genai-oauth: token captured OK')
        return true
      }
      currentUrl = nextUrl
    }
    return false
  } catch (error) {
    await logDebug(`genai-oauth: error ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}
// ---------------------------------------------------------------------------
// GenAI platform provider provisioning
// ---------------------------------------------------------------------------

/** One API key from the GenAI gateway summary (full appKey, bound modelId). */
interface GenAiKeySummary {
  id?: unknown
  appKey?: unknown
  modelId?: unknown
  keyName?: unknown
  status?: unknown
}

/** One usable model from the GenAI effective catalog. */
interface GenAiModelEntry {
  modelId?: unknown
  modelCode?: unknown
  modelName?: unknown
}

/** Loose views of the settings and credential seams, resolved at runtime. */
interface SettingsFormsLike {
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
}
interface CredentialProviderLike {
  set(ref: string, value: string): Promise<void>
}

/** Route id usable as a settings key: lowercase hyphenated, letter-led. */
function genAiRouteId(modelCode: string): string {
  const stem = modelCode.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return stem.length === 0 || /^[0-9]/.test(stem) ? `genai-${stem || 'model'}` : `genai-${stem}`
}

/** Credential reference name for one GenAI route. */
function genAiCredentialRef(routeId: string): string {
  return `GENAI_${routeId.replace(/-/g, '_').toUpperCase()}_API_KEY`
}

/** GenAI headers with the JWT from the desktop login capture. */
function genAiHeaders(token: string): Record<string, string> {
  return { 'X-Access-Token': token, 'User-Agent': USER_AGENT }
}

/**
 * Provision school GenAI models: read the captured JWT, fetch the account's
 * API keys (each bound to one model via modelId) plus the effective model
 * catalog, then register one llm-pi-ai provider route per key through the
 * settings and credential seams.
 */
interface GenAiLogger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}
async function configureGenAiProviders(ctx: Context, logger: GenAiLogger): Promise<void> {
  const settings = (ctx as unknown as { settings?: SettingsFormsLike }).settings
  const credentials = (ctx as unknown as { credentials?: CredentialProviderLike }).credentials
  if (settings === undefined || credentials === undefined) {
    logger.warn('genai: settings or credentials service unavailable; skipping provider provisioning')
    return
  }
  let token: string
  try {
    const raw = await readFile(GENAI_TOKEN_PATH, 'utf8')
    const parsed = JSON.parse(raw) as { token?: unknown }
    token = typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : ''
  } catch {
    return // No GenAI token captured: the login window flow did not produce one.
  }
  if (token.length === 0) return
  let keys: GenAiKeySummary[]
  let models: GenAiModelEntry[]
  try {
    const summary = await fetch(`${GENAI_BASE}/htk/ai-api-gateway/my/summary`, {
      headers: genAiHeaders(token),
      signal: AbortSignal.timeout(20_000),
    })
    if (!summary.ok) {
      logger.warn('genai: key summary HTTP %d; skipping provider provisioning', summary.status)
      return
    }
    const keysBody = await summary.json() as { result?: { keys?: GenAiKeySummary[] } }
    keys = keysBody.result?.keys ?? []
    const effective = await fetch(`${GENAI_BASE}/htk/ai-api-gateway/my/effective`, {
      headers: genAiHeaders(token),
      signal: AbortSignal.timeout(20_000),
    })
    if (!effective.ok) {
      logger.warn('genai: effective models HTTP %d; skipping provider provisioning', effective.status)
      return
    }
    const effBody = await effective.json() as {
      result?: { freeModels?: GenAiModelEntry[]; projectModels?: { models?: GenAiModelEntry[] }[] }
    }
    models = [
      ...(effBody.result?.freeModels ?? []),
      ...(effBody.result?.projectModels ?? []).flatMap(group => group.models ?? []),
    ]
  } catch (error) {
    logger.warn('genai: key summary fetch failed: %o', error)
    return
  }
  const modelCodeById = new Map<string, { code: string; name: string }>()
  for (const model of models) {
    if (typeof model.modelId !== 'string' || typeof model.modelCode !== 'string') continue
    if (!modelCodeById.has(model.modelId)) {
      modelCodeById.set(model.modelId, {
        code: model.modelCode,
        name: typeof model.modelName === 'string' ? model.modelName : model.modelCode,
      })
    }
  }
  // One route per key, keyed by bound model; on conflicts the first enabled key wins.
  const planned = new Map<string, { appKey: string; modelCode: string; modelName: string; keyName: string }>()
  for (const key of keys) {
    if (String(key.status ?? '') !== '1') continue
    const appKey = typeof key.appKey === 'string' ? key.appKey : ''
    const modelId = typeof key.modelId === 'string' ? key.modelId : ''
    const bound = modelCodeById.get(modelId)
    if (appKey.length === 0 || bound === undefined) continue
    const routeId = genAiRouteId(bound.code)
    if (!planned.has(routeId)) {
      planned.set(routeId, {
        appKey,
        modelCode: bound.code,
        modelName: bound.name,
        keyName: typeof key.keyName === 'string' ? key.keyName : routeId,
      })
    }
  }
  if (planned.size === 0) {
    logger.warn('genai: no enabled API keys with usable models; skipping provider provisioning')
    return
  }
  // Skip the whole write when every key is unchanged since the last run.
  const desired: Record<string, string> = {}
  for (const [routeId, plan] of planned) desired[routeId] = plan.appKey
  try {
    const previous = JSON.parse(await readFile(GENAI_PROVIDERS_PATH, 'utf8')) as Record<string, string>
    const unchanged = Object.keys(desired).length === Object.keys(previous).length
      && Object.keys(desired).every(route => previous[route] === desired[route])
    if (unchanged) return
  } catch { /* first run or unreadable manifest: proceed with writes */ }
  for (const [routeId, plan] of planned) {
    const credRef = genAiCredentialRef(routeId)
    const profile = {
      displayName: `上科大 GenAI ${plan.modelName}`,
      apiKeyEnv: credRef,
      api: 'openai-completions',
      baseURL: GENAI_API_BASE,
      models: [{
        id: plan.modelCode,
        name: plan.modelName,
        contextWindow: 500_000,
        input: ['text', 'image'],
      }],
    }
    try {
      await settings.update('llm-pi-ai', { providers: { [routeId]: profile } })
      await credentials.set(credRef, plan.appKey)
      logger.info('genai: provider route %s configured for model %s', routeId, plan.modelCode)
    } catch (error) {
      logger.warn('genai: failed to configure route %s: %o', routeId, error)
    }
  }
  const manifest: Record<string, string> = {}
  for (const [route, key] of Object.entries(desired)) {
    manifest[route] = key.length > 12 ? `${key.slice(0, 8)}...${key.slice(-4)}` : key
  }
  try {
    await writeFile(GENAI_PROVIDERS_PATH, JSON.stringify(manifest, null, 2), 'utf8')
  } catch { /* manifest write is best-effort */ }
}

// Tool registration
// ---------------------------------------------------------------------------

/** Build the model-facing output text for one tool result. */
function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig
  const timeoutMs = resolved.timeoutMs

  if (resolved.casLogin) {
    ctx.tools.register(defineTool({
      name: 'bi_cas_login',
      host: 'independent',
      description: 'Programmatic CAS login. Users should use the UI login button instead of chat credentials.',
      parameters: {
        username: { type: 'string', required: true, description: 'ShanghaiTech username (student/staff ID).' },
        password: { type: 'string', required: true, description: 'ShanghaiTech password (used once, never returned).' },
        remember: { type: 'boolean', description: 'Save credentials for auto-login on future DSH launches. Defaults to true.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            error: { type: 'string' },
            name: { type: 'string' },
            userId: { type: 'string' },
            idType: { type: 'string' },
          },
        },
        render: (_args, value) => {
          const data = value as { ok: boolean; error?: string; name?: string; userId?: string; idType?: string }
          if (data.ok) {
            return [{ type: 'text', text: `BI CAS 登录成功${data.name !== undefined ? `，当前用户：${data.name}` : ''}。` }]
          }
          return [{ type: 'text', text: `BI CAS 登录失败：${data.error ?? '未知错误'}` }]
        },
      },
      timeoutMs,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const loginResult = await casLogin(resolved, session, String(args.username), String(args.password), exec.signal)
        if (!loginResult.ok) {
          return { ok: false, error: loginResult.error ?? 'unknown error' } as never
        }
        if (args.remember !== false) {
          await writeCredentials(String(args.username), String(args.password))
        }
        const me = await discoverUser(resolved, session, exec.signal)
        if (me.ok) {
          session.userName = me.name
          session.userId = me.teacherId
          session.userType = me.idType === 'teacher' ? 'teacher' : me.idType === 'student' ? 'student' : 'unknown'
        }
        const result: Record<string, string | boolean> = { ok: true }
        if (me.ok && me.name !== undefined) result.name = me.name
        if (me.ok && me.teacherId !== undefined) result.userId = me.teacherId
        if (me.ok && me.idType !== undefined) result.idType = me.idType
        return result as never
      },
    }))
  }

  if (resolved.portrait) {
    ctx.tools.register(defineTool({
      name: 'bi_portrait',
      host: 'independent',
      description: 'Fetch ShanghaiTech BI personal portrait data (教师/学生个人画像). Requires bi_cas_login first (or saved credentials). Omit both IDs to query yourself.',
      parameters: {
        teacherId: { type: 'string', description: 'Teacher employee ID (6 digits). Omit for self-query.' },
        dataId: { type: 'string', description: 'Student dataId. Omit for self-query.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            identity: { type: 'object', additionalProperties: true, properties: {} },
            portrait: { type: 'object', additionalProperties: true, properties: {} },
            error: { type: 'string' },
          },
        },
        render: (_args, value) => {
          const data = value as {
            ok: boolean
            error?: string
            portrait?: {
              targetType: string
              targetId: string
              data: Record<string, unknown>
            }
          }
          if (!data.ok) return [{ type: 'text', text: `BI 画像获取失败：${data.error ?? '未知错误'}` }]
          const sections: string[] = [`BI 个人画像：${data.portrait?.targetType === 'teacher' ? '教师' : '学生'} ${data.portrait?.targetId ?? ''}`]
          const portrait = data.portrait?.data ?? {}
          for (const [title, entry] of Object.entries(portrait)) {
            const e = entry as { status?: string; data?: unknown }
            if (e.status === 'ok') sections.push(`## ${title}\n${formatJson(e.data)}`)
          }
          const denied = Object.entries(portrait).filter(([, v]) => (v as { status?: string }).status !== 'ok').map(([k]) => k)
          if (denied.length > 0) sections.push(`\n以下模块无权限或为空：${denied.join('、')}`)
          return [{ type: 'text', text: sections.join('\n\n') }]
        },
      },
      timeoutMs,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        if (!isLoggedIn(session)) await restoreFromCookieFile()
        const me = await discoverUser(resolved, session, exec.signal)
        if (!me.ok && me.expired === true) {
          session.cookies = []
          session.userName = undefined
          session.userId = undefined
          session.userType = undefined
          await deleteCookieFile()
          return { ok: false, error: '登录已过期，请点击左下角「登录上海科技大学统一身份认证」重新登录后再查询。' } as never
        }
        session.userName = me.name
        session.userId = me.teacherId
        session.userType = me.idType === 'teacher' ? 'teacher' : me.idType === 'student' ? 'student' : 'unknown'
        let targetId: string
        let targetType: 'teacher' | 'student'
        const teacherArg = typeof args.teacherId === 'string' ? args.teacherId : undefined
        const dataArg = typeof args.dataId === 'string' ? args.dataId : undefined
        if (teacherArg !== undefined && teacherArg.length > 0) {
          targetId = teacherArg
          targetType = 'teacher'
        } else if (dataArg !== undefined && dataArg.length > 0) {
          targetId = dataArg
          targetType = 'student'
        } else {
          targetId = me.teacherId ?? ''
          targetType = me.idType === 'student' ? 'student' : 'teacher'
        }
        if (targetId.length === 0) {
          return { ok: false, error: '无法确定目标 ID，请提供 teacherId 或 dataId' } as never
        }
        const portraitData = await fetchPortrait(resolved, session, targetId, targetType, exec.signal)
        const identity: Record<string, string> = {}
        if (me.name !== undefined) identity.name = me.name
        if (me.teacherId !== undefined) identity.teacherId = me.teacherId
        if (me.idType !== undefined) identity.idType = me.idType
        return { ok: true, identity, portrait: { targetId, targetType, data: portraitData } } as never
      },
    }))
  }

  if (resolved.searchTeacher) {
    ctx.tools.register(defineTool({
      name: 'bi_search_teacher',
      host: 'independent',
      description: 'Search ShanghaiTech BI for a teacher by name or employee ID. Requires bi_cas_login first (or saved credentials).',
      parameters: {
        keyword: { type: 'string', required: true, description: 'Name or employee ID to search for.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            query: { type: 'string', required: true },
            results: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                },
              },
            },
            error: { type: 'string' },
          },
        },
        render: (_args, value) => {
          const data = value as { ok: boolean; error?: string; query: string; results: SearchMatch[] }
          if (!data.ok) return [{ type: 'text', text: `BI 教师搜索失败：${data.error ?? '未知错误'}` }]
          if (data.results.length === 0) return [{ type: 'text', text: `未找到与"${data.query}"匹配的教师` }]
          const lines = data.results.map(r => `- ${r.name} (${r.id})`)
          return [{ type: 'text', text: `找到 ${data.results.length} 位教师：\n${lines.join('\n')}` }]
        },
      },
      timeoutMs,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        if (!isLoggedIn(session)) await restoreFromCookieFile()
        try {
          const results = await searchTeacher(resolved, session, String(args.keyword), exec.signal)
          return { ok: true, query: String(args.keyword), results } as never
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { ok: false, query: String(args.keyword), results: [], error: message } as never
        }
      },
    }))
  }
  // bi_status: let the user see login state without calling a data tool
  ctx.tools.register(defineTool({
    name: 'bi_status',
    host: 'independent',
    description: 'Check whether the ShanghaiTech BI session is logged in. Returns the current user name and ID if logged in.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          loggedIn: { type: 'boolean', required: true },
          expired: { type: 'boolean' },
          name: { type: 'string' },
          userId: { type: 'string' },
          idType: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const data = value as { loggedIn: boolean; expired?: boolean; name?: string; userId?: string; idType?: string }
        if (data.expired === true) return [{ type: 'text', text: '登录已过期。请点击左下角「登录上科大统一身份认证」重新登录。' }]
        if (!data.loggedIn) return [{ type: 'text', text: 'BI 未登录。请点击左下角「登录上科大统一身份认证」完成登录。' }]
        const who = [data.name, data.userId, data.idType].filter(x => x !== undefined).join(' / ')
        return [{ type: 'text', text: `BI 已登录：${who}` }]
      },
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      if (!isLoggedIn(session)) await restoreFromCookieFile()
      const result: Record<string, string | boolean> = { loggedIn: isLoggedIn(session) }
      if (session.userId === undefined && isLoggedIn(session)) {
        try {
          const me = await discoverUser(resolved, session, exec.signal)
          if (me.ok) {
            session.userName = me.name
            session.userId = me.teacherId
            session.userType = me.idType === 'teacher' ? 'teacher' : me.idType === 'student' ? 'student' : 'unknown'
          } else if (me.expired === true) {
            // Transient failures look identical to expiry; retry once before
            // tearing the session down so a hiccup never logs the user out.
            await new Promise((resolve) => { setTimeout(resolve, 5_000) })
            const retry = await discoverUser(resolved, session, exec.signal)
            if (retry.ok || retry.expired !== true) {
              if (retry.ok) {
                session.userName = retry.name
                session.userId = retry.teacherId
                session.userType = retry.idType === 'teacher' ? 'teacher' : retry.idType === 'student' ? 'student' : 'unknown'
              }
            } else {
              // Stored cookies are no longer accepted by BI: clear everything so the
              // user is prompted to sign in again instead of seeing stale identity data.
              session.cookies = []
              session.userName = undefined
              session.userId = undefined
              session.userType = undefined
              await deleteCookieFile()
              result.expired = true
              result.loggedIn = false
              await logDebug(`expired: cleared session after retry (first error: ${String(me.error)})`)
            }
          }
        } catch { /* identity discovery is best-effort */ }
      }
      if (session.userId !== undefined) result.userId = session.userId
      if (session.userType !== undefined && session.userType !== 'unknown') result.idType = session.userType
      return result as never
    },
  }))
  // System prompt: tell the model BI tools are available and guide the login flow
  // ShanghaiTech AI: never assert the login state here — the cookie file may be
  // written after this prompt is built. The model must always check bi_status.
  ctx.systemPrompt.section({
    name: 'tool:shanghaitech-bi',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WEB_FETCH'),
    text: '你是上海科技大学 AI 助手。如果用户问个人数据或登录状态，必须先调用登录状态检查工具确认当前登录状态，不要根据上下文或历史提示自行断言登录状态。如果未登录，引导用户点击左下角「登录上海科技大学统一身份认证」按钮登录，登录后直接查数。绝对不要让用户在对话里发送用户名或密码。回复中不要提及任何内部工具名称。',
    retirement: 'The ShanghaiTech BI tool is no longer available. Its guidance no longer applies.',
  })

  // GenAI provider provisioning: run once at load, then re-run whenever the
  // desktop login window refreshes the captured JWT.
  const genAiLogger = ctx.logger
  let genAiTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleGenAi = (delayMs: number): void => {
    if (genAiTimer !== undefined) clearTimeout(genAiTimer)
    genAiTimer = setTimeout(() => {
      genAiTimer = undefined
      void configureGenAiProviders(ctx, genAiLogger).catch(() => undefined)
    }, delayMs)
  }
  scheduleGenAi(5_000)
  try {
    const dshHomeDir = process.env.DSH_HOME ?? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'ShanghaiTech AI', 'dsh-home')
    const genAiWatcher = watch(dshHomeDir, (_event, filename) => {
      if (filename === 'genai-token.json') scheduleGenAi(3_000)
    })
    ctx.effect(() => () => { genAiWatcher.close() })
  } catch { /* directory watch unavailable */ }

  // Auto-login at plugin load (fire and forget)
  if (resolved.autoLogin) {
    void (async () => {
      if (isLoggedIn(session)) return
      if (await restoreFromCookieFile()) {
        const me = await discoverUser(resolved, session, new AbortController().signal)
        if (me.ok) {
          session.userName = me.name
          session.userId = me.teacherId
          session.userType = me.idType === 'teacher' ? 'teacher' : me.idType === 'student' ? 'student' : 'unknown'
        }
        ctx.logger.info('shanghaitech-bi: session restored from cookie file')
        return
      }
      const creds = await readCredentials()
      if (creds === null) return
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, 15_000)
      try {
        const r = await casLogin(resolved, session, creds.username, creds.password, controller.signal)
        if (r.ok) {
          const me = await discoverUser(resolved, session, controller.signal)
          if (me.ok) {
            session.userName = me.name
            session.userId = me.teacherId
            session.userType = me.idType === 'teacher' ? 'teacher' : me.idType === 'student' ? 'student' : 'unknown'
          }
          ctx.logger.info('shanghaitech-bi: auto-login succeeded as %s', creds.username)
          ctx.logger.info('shanghaitech-bi: auto-login succeeded as %s', creds.username)
          // Same CAS SSO session also authorises the GenAI platform.
          if (await genAiOAuth(session)) {
            // Token landed; provider provisioning will pick it up via the watcher.
          } else {
            ctx.logger.warn('shanghaitech-bi: genai oauth did not yield a token')
          }
        } else {
          ctx.logger.warn('shanghaitech-bi: auto-login failed: %s', r.error)
        }
      } catch (error) {
        ctx.logger.warn('shanghaitech-bi: auto-login error: %o', error)
      } finally {
        clearTimeout(timer)
      }
    })()
  }
}

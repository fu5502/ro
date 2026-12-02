/**
 * 鉴权路由 + 全局守卫钩子（含 admin / user 角色隔离）
 *
 *  POST /api/v1/auth/login   { username, password } → 设 Cookie
 *  POST /api/v1/auth/logout  → 清 Cookie
 *  GET  /api/v1/auth/status  → { enabled, authenticated, passwordConfigured, username, role }
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../core/config.js'
import {
  SESSION_COOKIE,
  verifyLogin,
  createSession,
  destroySession,
  validateSession,
  verifyApiKey,
  parseCookie,
  isPasswordConfigured,
  type AuthContext,
} from '../core/auth/index.js'

// 无需鉴权即可访问的路径（登录闭环 + 登录页资源）
const PUBLIC_PATHS = new Set<string>([
  '/login.html',
  '/login.js',
  '/style.css', // 登录页复用主样式表
  '/api/v1/auth/login',
  '/api/v1/auth/status',
  '/favicon.ico',
])

const USER_EXACT_ALLOWED = new Set<string>([
  'POST /api/v1/auth/logout',
  'GET /api/v1/auth/status',
  'GET /api/v1/search',
  'GET /api/v1/search/aggregate',
  'GET /api/v1/search/songlist',
  'GET /api/v1/search/songlist/aggregate',
  'GET /api/v1/search/songlist/detail',
  'GET /api/v1/playlists',
  'POST /api/v1/local-download',
  'POST /api/v1/local-download/batch',
])

/** 判断普通账号（role=user）是否允许访问该 API 路由 */
function isUserAllowedApi(method: string, url: string): boolean {
  const m = method.toUpperCase()
  if (USER_EXACT_ALLOWED.has(`${m} ${url}`)) return true
  if (m === 'GET' && /^\/api\/v1\/playlists\/[^/]+$/.test(url)) return true
  if (m === 'POST' && /^\/api\/v1\/playlists\/[^/]+\/local-download$/.test(url)) return true
  if (m === 'GET' && /^\/api\/v1\/local-download\/jobs\/[^/]+$/.test(url)) return true
  if (m === 'GET' && /^\/api\/v1\/local-download\/file\/[^/]+$/.test(url)) return true
  return false
}

function getToken(req: FastifyRequest): string | undefined {
  return parseCookie(req.headers.cookie, SESSION_COOKIE)
}

function getApiKey(req: FastifyRequest): string | undefined {
  const h = req.headers['x-api-key']
  if (typeof h === 'string' && h) return h
  const auth = req.headers.authorization
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7)
  return undefined
}

export function getAuthContext(req: FastifyRequest): AuthContext | null {
  if (!config.auth.enabled) {
    return {
      authenticated: true,
      username: config.auth.webLogin.username || 'admin',
      role: 'admin',
    }
  }
  const sess = validateSession(getToken(req))
  if (sess) {
    return { authenticated: true, username: sess.username, role: sess.role }
  }
  if (verifyApiKey(getApiKey(req))) {
    return { authenticated: true, username: 'api-key', role: 'admin' }
  }
  return null
}

/**
 * 在根 app 上安装全局鉴权守卫（须在注册业务路由/静态资源前调用）。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerAuthGuard(app: any): void {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!config.auth.enabled) return
    const url = (req.raw.url ?? '').split('?')[0]!
    if (PUBLIC_PATHS.has(url)) return

    const ctx = getAuthContext(req)
    if (!ctx) {
      if (url.startsWith('/api/')) {
        return reply.code(401).send({ error: '未授权，请先登录或提供有效 API Key' })
      }
      return reply.redirect('/login.html')
    }

    if (ctx.role === 'user' && url.startsWith('/api/') && !isUserAllowedApi(req.method, url)) {
      return reply.code(403).send({ error: '权限不足：普通账号仅支持搜索、查看歌单与下载到本地' })
    }
  })
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/v1/auth/login', async (req, reply) => {
    const body = (req.body ?? {}) as { username?: string; password?: string }
    if (!isPasswordConfigured()) {
      return reply.code(400).send({ error: '尚未设置登录密码，请在 config.yaml 的 auth.webLogin.password 配置后重启' })
    }
    const verified = verifyLogin(body.username ?? '', body.password ?? '')
    if (!verified.ok) {
      return reply.code(401).send({ error: '用户名或密码错误' })
    }
    const token = createSession(verified.username, verified.role)
    reply.header('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`)
    return { ok: true, username: verified.username, role: verified.role }
  })

  app.post('/api/v1/auth/logout', async (req, reply) => {
    destroySession(getToken(req))
    reply.header('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`)
    return { ok: true }
  })

  app.get('/api/v1/auth/status', async (req) => {
    const ctx = getAuthContext(req)
    return {
      enabled: config.auth.enabled,
      authenticated: Boolean(ctx),
      passwordConfigured: isPasswordConfigured(),
      username: ctx?.username ?? null,
      role: ctx?.role ?? null,
    }
  })
}

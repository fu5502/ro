/**
 * 鉴权 — 支持管理员（admin）与普通用户（user）的轻量多账号方案
 *
 * 两种通行方式：
 *   1. Web 登录：用户名+密码 → 签发内存 session token，写 HttpOnly Cookie（ro_sess）
 *   2. API Key：请求头 x-api-key 或 Authorization: Bearer <key>（视作 admin）
 *
 * 关闭鉴权（config.auth.enabled=false）时全部放行（视作 admin）。
 */
import crypto from 'node:crypto'
import { config, type UserRole } from '../config.js'

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 天
export const SESSION_COOKIE = 'ro_sess'

export interface Session {
  token: string
  username: string
  role: UserRole
  createdAt: number
  expiresAt: number
}

export interface AuthContext {
  authenticated: boolean
  username: string
  role: UserRole
}

const sessions = new Map<string, Session>()

function sweep(): void {
  const now = Date.now()
  for (const [t, s] of sessions) if (s.expiresAt <= now) sessions.delete(t)
}

/** 校验 Web 登录凭据（时间安全比较），命中返回用户名与角色 */
export function verifyLogin(
  username: string,
  password: string,
): { ok: true; username: string; role: UserRole } | { ok: false } {
  const adminUser = config.auth.webLogin.username
  const adminPass = config.auth.webLogin.password
  if (adminUser && adminPass && safeEqual(username, adminUser) && safeEqual(password, adminPass)) {
    return { ok: true, username: adminUser, role: 'admin' }
  }

  for (const u of config.auth.users ?? []) {
    if (!u?.username || !u?.password) continue
    if (safeEqual(username, u.username) && safeEqual(password, u.password)) {
      return {
        ok: true,
        username: u.username,
        role: u.role === 'admin' ? 'admin' : 'user',
      }
    }
  }
  return { ok: false }
}

/** 签发新 session，返回 token */
export function createSession(username: string, role: UserRole): string {
  sweep()
  const token = crypto.randomBytes(32).toString('hex')
  const now = Date.now()
  sessions.set(token, { token, username, role, createdAt: now, expiresAt: now + SESSION_TTL_MS })
  return token
}

/** 校验 session token 是否有效，有效则返回 Session */
export function validateSession(token: string | undefined): Session | undefined {
  if (!token) return undefined
  const s = sessions.get(token)
  if (!s) return undefined
  if (s.expiresAt <= Date.now()) {
    sessions.delete(token)
    return undefined
  }
  return s
}

/** 销毁 session（登出） */
export function destroySession(token: string | undefined): void {
  if (token) sessions.delete(token)
}

/** 注销指定用户的所有活跃 session（删除账号时调用） */
export function destroySessionsByUsername(username: string): void {
  for (const [t, s] of sessions) {
    if (s.username === username) sessions.delete(t)
  }
}

/** 校验 API Key */
export function verifyApiKey(key: string | undefined): boolean {
  const k = config.auth.apiKey
  if (!k || !key) return false
  return safeEqual(key, k)
}

/** 是否已配置密码（前端登录页据此提示） */
export function isPasswordConfigured(): boolean {
  if (config.auth.webLogin.password) return true
  return (config.auth.users ?? []).some((u) => Boolean(u?.username && u?.password))
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

/** 解析 Cookie 头，取指定 name */
export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim())
  }
  return undefined
}

/**
 * 在线试听路由
 *   POST /api/v1/preview         取 128k 试听 URL（复用 orchestrator 取 URL 逻辑，不落盘）
 *   GET  /api/v1/preview/stream  代理中转音频流（绕过音源防盗链 Referer/UA 限制）
 *   GET  /api/v1/preview/local   本地已下载文件试听（按任务 ID 取文件流）
 */
import type { FastifyInstance } from 'fastify'
import { orchestrator } from '../core/orchestrator/index.js'
import { isPlatform, ALL_PLATFORMS } from '../core/search/index.js'
import type { MusicInfo } from '../core/adapters/common.js'
import { logger } from '../core/logger.js'
import { taskStore } from '../core/db/index.js'
import { config } from '../core/config.js'
import fs from 'node:fs'
import path from 'node:path'

interface PreviewBody {
  platform?: string
  musicInfo?: MusicInfo
}

export async function previewRoutes(app: FastifyInstance): Promise<void> {
  // 取试听 URL：128k 足够试听，且各平台最稳定（下载走全链路，试听不落盘）
  app.post<{ Body: PreviewBody }>('/api/v1/preview', async (req, reply) => {
    const { platform, musicInfo } = req.body ?? {}
    if (!platform || !isPlatform(platform)) return reply.code(400).send({ error: 'invalid platform', valid: ALL_PLATFORMS })
    if (!musicInfo || !musicInfo.songmid || !musicInfo.name) return reply.code(400).send({ error: 'musicInfo (with songmid & name) is required' })

    try {
      const { result, attempts } = await orchestrator.resolveUrl({
        platform,
        musicInfo,
        quality: '128k',
        allowToggleSource: true,
      })
      return {
        url: result.url,
        quality: result.quality,
        sourceId: result.sourceId,
        platform: result.platform,
        toggled: result.toggled,
        name: musicInfo.name,
        singer: musicInfo.singer ?? '',
        attempts: attempts.length,
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      logger.warn({ platform, name: musicInfo.name, error }, '[preview] resolve url failed')
      return reply.code(502).send({ error: `试听地址获取失败: ${error}` })
    }
  })

  // 代理中转：浏览器 <audio> 直连音源 URL 会被防盗链拒绝（需要特定 Referer/UA），
  // 由服务端转发（保持 Cookie/API Key 鉴权，且不暴露音源真实地址）。
  app.get<{ Querystring: { url?: string } }>('/api/v1/preview/stream', async (req, reply) => {
    const target = req.query.url
    if (!target) return reply.code(400).send({ error: 'url query param is required' })
    if (!/^https?:\/\//i.test(target)) return reply.code(400).send({ error: 'only http(s) urls allowed' })
    if (target.length > 2048) return reply.code(400).send({ error: 'url too long' })

    try {
      // 用 Node 原生 fetch 转发；带常见浏览器 UA 应对部分音源 UA 校验
      const upstream = await fetch(target, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: '*/*',
          Referer: 'https://music.163.com/',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
      })
      if (!upstream.ok) {
        logger.warn({ target, status: upstream.status }, '[preview] upstream status')
        return reply.code(upstream.status).send({ error: `上游返回 ${upstream.status}` })
      }

      // 回传音频流（支持 Range 请求以便拖动进度条）
      const contentType = upstream.headers.get('content-type') ?? 'audio/mpeg'
      const contentLength = upstream.headers.get('content-length')
      reply.header('Content-Type', contentType)
      if (contentLength) reply.header('Content-Length', contentLength)
      reply.header('Cache-Control', 'no-store')
      reply.header('Accept-Ranges', 'bytes')

      const body = upstream.body
      if (body) return reply.send(body)
      // 兜底：无 body 时读 buffer
      const buf = Buffer.from(await upstream.arrayBuffer())
      return reply.send(buf)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      logger.warn({ target, error }, '[preview] stream proxy failed')
      return reply.code(502).send({ error: `音频流代理失败: ${error}` })
    }
  })

  // 本地已下载文件试听：按任务 ID 定位文件，流式返回（支持 Range 拖动进度）
  app.get<{ Querystring: { id?: string } }>('/api/v1/preview/local', async (req, reply) => {
    const taskId = req.query.id
    if (!taskId) return reply.code(400).send({ error: 'id query param is required' })

    const row = taskStore.get(taskId)
    if (!row || !row.file_path) return reply.code(404).send({ error: 'task not found or no file' })
    const status = row.status
    if (status !== 'completed' && status !== 'completed_with_warnings') {
      return reply.code(409).send({ error: 'task not completed yet' })
    }

    const filePath = row.file_path
    // 安全校验：只允许读取下载目录内的文件，防路径穿越
    const downloadDir = path.resolve(config.download.dir)
    const resolved = path.resolve(filePath)
    if (resolved !== downloadDir && !resolved.startsWith(downloadDir + path.sep)) {
      logger.warn({ taskId, filePath }, '[preview] local path outside download dir, blocked')
      return reply.code(403).send({ error: 'path not allowed' })
    }

    let stat: fs.Stats
    try {
      stat = fs.statSync(resolved)
      if (!stat.isFile()) return reply.code(404).send({ error: 'not a file' })
    } catch {
      return reply.code(404).send({ error: 'file not found' })
    }

    // Range 支持（<audio> 拖动进度条会发 Range 请求）
    const range = req.headers.range
    const size = stat.size
    const ext = path.extname(resolved).toLowerCase()
    const contentType =
      ext === '.flac' ? 'audio/flac'
      : ext === '.m4a' ? 'audio/mp4'
      : ext === '.wav' ? 'audio/wav'
      : 'audio/mpeg'

    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0
        let end = m[2] ? parseInt(m[2], 10) : size - 1
        if (Number.isNaN(start)) start = 0
        if (Number.isNaN(end)) end = size - 1
        if (start > end || start >= size) return reply.code(416).send({ error: 'range not satisfiable' })
        end = Math.min(end, size - 1)
        reply.code(206)
        reply.header('Content-Range', `bytes ${start}-${end}/${size}`)
        reply.header('Content-Length', String(end - start + 1))
        reply.header('Accept-Ranges', 'bytes')
        reply.header('Content-Type', contentType)
        reply.header('Cache-Control', 'no-store')
        return reply.send(fs.createReadStream(resolved, { start, end }))
      }
    }

    reply.header('Content-Type', contentType)
    reply.header('Content-Length', String(size))
    reply.header('Accept-Ranges', 'bytes')
    reply.header('Cache-Control', 'no-store')
    return reply.send(fs.createReadStream(resolved))
  })
}

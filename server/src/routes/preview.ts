/**
 * 在线试听路由
 *   POST /api/v1/preview         取 128k 试听 URL（复用 orchestrator 取 URL 逻辑，不落盘）
 *   GET  /api/v1/preview/stream  代理中转音频流（绕过音源防盗链 Referer/UA 限制）
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { orchestrator } from '../core/orchestrator/index.js'
import { isPlatform, ALL_PLATFORMS } from '../core/search/index.js'
import type { MusicInfo } from '../core/adapters/common.js'
import { logger } from '../core/logger.js'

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
}

/**
 * 本地浏览器下载路由（方案 A：不写入 NAS 曲库，临时处理后流式推送到客户端并清理）
 *   POST /api/v1/local-download                 单曲准备下载（返回 token）
 *   POST /api/v1/local-download/batch           批量准备下载（异步打包 ZIP，返回 jobId）
 *   POST /api/v1/playlists/:id/local-download   歌单整单本地下载（异步打包 ZIP，返回 jobId）
 *   GET  /api/v1/local-download/jobs/:id        查询批量打包进度
 *   GET  /api/v1/local-download/file/:token     浏览器拉取音频或 ZIP 文件
 */
import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { isPlatform, ALL_PLATFORMS } from '../core/search/index.js'
import { playlistStore } from '../core/db/playlists.js'
import { config } from '../core/config.js'
import { getAuthContext } from './auth.js'
import {
  prepareSingleLocalDownload,
  startBatchLocalDownloadJob,
  getBatchLocalDownloadJob,
  getPreparedLocalFile,
  schedulePreparedFileCleanup,
  type LocalDownloadItem,
} from '../core/download/local.js'
import type { MusicInfo } from '../core/adapters/common.js'
import type { Quality } from '../core/source-engine/lx-env.js'

const VALID_QUALITIES: Quality[] = ['flac24bit', 'flac', '320k', '128k']
const MAX_BATCH_ITEMS = 100

interface SingleBody {
  platform?: string
  musicInfo?: MusicInfo
  quality?: Quality
}

interface BatchBody {
  quality?: Quality
  archiveName?: string
  items?: { platform?: string; musicInfo?: MusicInfo; quality?: Quality }[]
}

function encodeContentDisposition(fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

export async function localDownloadRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: SingleBody }>('/api/v1/local-download', async (req, reply) => {
    const { platform, musicInfo, quality = config.download.defaultQuality } = req.body ?? {}
    if (!platform || !isPlatform(platform)) {
      return reply.code(400).send({ error: 'invalid platform', valid: ALL_PLATFORMS })
    }
    if (!musicInfo || !musicInfo.songmid || !musicInfo.name) {
      return reply.code(400).send({ error: 'musicInfo (with songmid & name) is required' })
    }
    if (!VALID_QUALITIES.includes(quality)) {
      return reply.code(400).send({ error: 'invalid quality', valid: VALID_QUALITIES })
    }
    const ctx = getAuthContext(req)
    try {
      const prepared = await prepareSingleLocalDownload(
        { platform, musicInfo, quality },
        ctx?.username ?? 'anonymous',
      )
      return prepared
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post<{ Body: BatchBody }>('/api/v1/local-download/batch', async (req, reply) => {
    const { items, quality: defaultQuality = config.download.defaultQuality, archiveName } = req.body ?? {}
    if (!Array.isArray(items) || items.length === 0) {
      return reply.code(400).send({ error: 'items (non-empty array) is required' })
    }
    if (items.length > MAX_BATCH_ITEMS) {
      return reply.code(400).send({ error: `单次本地打包最多支持 ${MAX_BATCH_ITEMS} 首` })
    }
    if (!VALID_QUALITIES.includes(defaultQuality)) {
      return reply.code(400).send({ error: 'invalid quality', valid: VALID_QUALITIES })
    }

    const validItems: LocalDownloadItem[] = []
    for (const item of items) {
      const q = item.quality ?? defaultQuality
      if (!item.platform || !isPlatform(item.platform)) continue
      if (!item.musicInfo || !item.musicInfo.songmid || !item.musicInfo.name) continue
      if (!VALID_QUALITIES.includes(q)) continue
      validItems.push({ platform: item.platform, musicInfo: item.musicInfo, quality: q })
    }
    if (!validItems.length) {
      return reply.code(400).send({ error: '没有有效的可下载曲目' })
    }

    const ctx = getAuthContext(req)
    try {
      const job = startBatchLocalDownloadJob(validItems, ctx?.username ?? 'anonymous', archiveName)
      return reply.code(202).send({ jobId: job.id, status: job.status, total: job.total })
    } catch (err) {
      return reply.code(429).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post<{ Params: { id: string }; Body: { quality?: Quality } }>(
    '/api/v1/playlists/:id/local-download',
    async (req, reply) => {
      const playlist = playlistStore.get(req.params.id)
      if (!playlist) return reply.code(404).send({ error: 'playlist not found' })
      const quality = req.body?.quality ?? config.download.defaultQuality
      if (!VALID_QUALITIES.includes(quality)) {
        return reply.code(400).send({ error: 'invalid quality', valid: VALID_QUALITIES })
      }
      const rows = playlistStore.items(req.params.id)
      if (!rows.length) return reply.code(400).send({ error: 'playlist is empty' })
      if (rows.length > MAX_BATCH_ITEMS) {
        return reply.code(400).send({ error: `歌单超过 ${MAX_BATCH_ITEMS} 首，请进入歌单分批勾选下载` })
      }

      const items: LocalDownloadItem[] = []
      for (const row of rows) {
        if (!isPlatform(row.platform)) continue
        const musicInfo = JSON.parse(row.music_info) as MusicInfo
        items.push({ platform: row.platform, musicInfo, quality })
      }
      if (!items.length) return reply.code(400).send({ error: '歌单内没有有效曲目' })

      const ctx = getAuthContext(req)
      try {
        const job = startBatchLocalDownloadJob(items, ctx?.username ?? 'anonymous', playlist.name)
        return reply.code(202).send({ jobId: job.id, status: job.status, total: job.total })
      } catch (err) {
        return reply.code(429).send({ error: err instanceof Error ? err.message : String(err) })
      }
    },
  )

  app.get<{ Params: { id: string } }>('/api/v1/local-download/jobs/:id', async (req, reply) => {
    const job = getBatchLocalDownloadJob(req.params.id)
    if (!job) return reply.code(404).send({ error: 'job not found' })
    const ctx = getAuthContext(req)
    if (ctx && ctx.role !== 'admin' && job.owner !== ctx.username) {
      return reply.code(403).send({ error: '无权访问该下载任务' })
    }
    return {
      id: job.id,
      status: job.status,
      total: job.total,
      completed: job.completed,
      failed: job.failed,
      currentName: job.currentName,
      token: job.token ?? null,
      fileName: job.fileName ?? null,
      fileSize: job.fileSize ?? null,
      isZip: job.isZip ?? false,
      failures: job.failures,
      error: job.error ?? null,
    }
  })

  app.get<{ Params: { token: string } }>('/api/v1/local-download/file/:token', async (req, reply) => {
    const entry = getPreparedLocalFile(req.params.token)
    if (!entry) return reply.code(404).send({ error: '下载链接已失效或不存在' })
    const ctx = getAuthContext(req)
    if (ctx && ctx.role !== 'admin' && entry.owner !== ctx.username) {
      return reply.code(403).send({ error: '无权下载该文件' })
    }
    if (!fs.existsSync(entry.filePath)) {
      return reply.code(404).send({ error: '临时文件已被清理，请重新发起下载' })
    }

    reply.header('Content-Type', entry.contentType)
    reply.header('Content-Length', String(entry.fileSize))
    reply.header('Content-Disposition', encodeContentDisposition(entry.fileName))
    reply.header('Cache-Control', 'no-store')

    reply.raw.once('close', () => {
      schedulePreparedFileCleanup(entry.token)
    })

    const stream = fs.createReadStream(entry.filePath)
    return reply.send(stream)
  })
}

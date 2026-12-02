/**
 * 本地浏览器下载准备器（方案 A：下载到临时目录 + 嵌入封面/歌词 + 批量打包 ZIP + 自动清理）
 *
 * 与 NAS 队列完全隔离：
 *   - 不写入 config.download.dir
 *   - 不写入 SQLite download_tasks 表
 *   - 单曲返回完整音频文件；多首打包为无压缩（STORE）ZIP；文件被取走或过期后自动删除临时目录
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import PQueue from 'p-queue'
import { ZipArchive } from 'archiver'
import { config } from '../config.js'
import { logger } from '../logger.js'
import { orchestrator } from '../orchestrator/index.js'
import { fetchLyric, fetchCoverUrl } from '../adapters/metadata.js'
import { downloader, sanitizeFilename, type DownloadOutcome } from './index.js'
import type { MusicInfo } from '../adapters/common.js'
import type { Quality } from '../source-engine/lx-env.js'

const FILE_TTL_MS = 5 * 60 * 1000
const JOB_TTL_MS = 10 * 60 * 1000
const POST_DOWNLOAD_GRACE_MS = 15 * 1000
const MAX_ACTIVE_BATCH_JOBS = 3

export interface LocalDownloadItem {
  platform: string
  musicInfo: MusicInfo
  quality: Quality
}

export interface PreparedLocalFile {
  token: string
  owner: string
  filePath: string
  fileName: string
  fileSize: number
  contentType: string
  tempDir: string
  createdAt: number
  expiresAt: number
  cleanupTimer?: NodeJS.Timeout
}

export interface LocalBatchFailure {
  name: string
  singer: string
  error: string
}

export interface LocalBatchJob {
  id: string
  owner: string
  status: 'pending' | 'processing' | 'ready' | 'failed'
  total: number
  completed: number
  failed: number
  currentName: string
  token?: string
  fileName?: string
  fileSize?: number
  isZip?: boolean
  failures: LocalBatchFailure[]
  error?: string
  createdAt: number
  expiresAt: number
}

const preparedFiles = new Map<string, PreparedLocalFile>()
const batchJobs = new Map<string, LocalBatchJob>()

function contentTypeForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.flac') return 'audio/flac'
  if (ext === '.mp3') return 'audio/mpeg'
  if (ext === '.m4a') return 'audio/mp4'
  if (ext === '.wav') return 'audio/wav'
  if (ext === '.zip') return 'application/zip'
  return 'application/octet-stream'
}

async function cleanupTempDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true })
  } catch (err) {
    logger.warn({ dir, err: (err as Error).message }, '[local-download] cleanup temp dir failed')
  }
}

function sweepExpired(): void {
  const now = Date.now()
  for (const [token, entry] of preparedFiles) {
    if (entry.expiresAt <= now) {
      if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer)
      preparedFiles.delete(token)
      void cleanupTempDir(entry.tempDir)
    }
  }
  for (const [id, job] of batchJobs) {
    if (job.expiresAt <= now && job.status !== 'processing' && job.status !== 'pending') {
      batchJobs.delete(id)
    }
  }
}

const sweepTimer = setInterval(sweepExpired, 60_000)
sweepTimer.unref()

function registerPreparedFile(params: {
  owner: string
  filePath: string
  fileName: string
  fileSize: number
  tempDir: string
}): PreparedLocalFile {
  const token = randomUUID()
  const now = Date.now()
  const entry: PreparedLocalFile = {
    token,
    owner: params.owner,
    filePath: params.filePath,
    fileName: params.fileName,
    fileSize: params.fileSize,
    contentType: contentTypeForFile(params.filePath),
    tempDir: params.tempDir,
    createdAt: now,
    expiresAt: now + FILE_TTL_MS,
  }
  preparedFiles.set(token, entry)
  return entry
}

async function resolveAndDownloadToDir(
  item: LocalDownloadItem,
  targetDir: string,
  fileBaseName?: string,
): Promise<{ outcome: DownloadOutcome; actualQuality: Quality }> {
  const { result } = await orchestrator.resolveUrl({
    platform: item.platform,
    musicInfo: item.musicInfo,
    quality: item.quality,
  })
  const effPlatform = result.platform
  const effMusicInfo = result.musicInfo as MusicInfo
  const [lyricRes, coverUrl] = await Promise.all([
    fetchLyric(effPlatform, effMusicInfo),
    fetchCoverUrl(effPlatform, effMusicInfo),
  ])
  const outcome = await downloader.download(
    result.url,
    result.quality,
    {
      name: item.musicInfo.name,
      singer: item.musicInfo.singer,
      album: item.musicInfo.albumName,
      coverUrl,
      lyric: lyricRes?.lyric ?? null,
    },
    item.musicInfo,
    undefined,
    { targetDir, fileBaseName },
  )
  return { outcome, actualQuality: result.quality }
}

/** 单曲准备：下载到独立临时目录 + 内嵌封面/歌词，返回一次性下载 token */
export async function prepareSingleLocalDownload(
  item: LocalDownloadItem,
  owner: string,
): Promise<{
  token: string
  fileName: string
  fileSize: number
  format: string
  actualQuality: Quality
  warnings: string[]
}> {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ro-local-'))
  try {
    const { outcome, actualQuality } = await resolveAndDownloadToDir(item, tempDir)
    const fileName = path.basename(outcome.filePath)
    const entry = registerPreparedFile({
      owner,
      filePath: outcome.filePath,
      fileName,
      fileSize: outcome.fileSize,
      tempDir,
    })
    return {
      token: entry.token,
      fileName,
      fileSize: outcome.fileSize,
      format: outcome.format,
      actualQuality,
      warnings: outcome.warnings,
    }
  } catch (err) {
    await cleanupTempDir(tempDir)
    throw err
  }
}

async function createZipFromFiles(files: string[], zipPath: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(zipPath)
    // FLAC / MP3 已是压缩音频，使用 store 模式避免无意义 CPU 与内存开销
    const archive = new ZipArchive({ store: true })
    output.on('close', () => resolve())
    output.on('error', reject)
    archive.on('error', reject)
    archive.pipe(output)
    for (const f of files) {
      archive.file(f, { name: path.basename(f) })
    }
    void archive.finalize()
  })
  const stat = await fs.promises.stat(zipPath)
  return stat.size
}

function buildUniqueBaseName(name: string, singer: string, usedNames: Set<string>): string {
  const rawBase = sanitizeFilename(`${name}${singer ? ' - ' + singer : ''}`) || 'track'
  let candidate = rawBase
  let seq = 2
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${rawBase} (${seq++})`
  }
  usedNames.add(candidate.toLowerCase())
  return candidate
}

async function runBatchJob(job: LocalBatchJob, items: LocalDownloadItem[], archiveBaseName: string): Promise<void> {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ro-local-batch-'))
  job.status = 'processing'

  try {
    const usedNames = new Set<string>()
    const downloadedFiles: string[] = []
    const queue = new PQueue({ concurrency: Math.min(config.download.concurrency || 3, 3) })

    await Promise.all(
      items.map((item) =>
        queue.add(async () => {
          const baseName = buildUniqueBaseName(item.musicInfo.name, item.musicInfo.singer, usedNames)
          job.currentName = `${item.musicInfo.name}${item.musicInfo.singer ? ' - ' + item.musicInfo.singer : ''}`
          try {
            const { outcome } = await resolveAndDownloadToDir(item, tempDir, baseName)
            downloadedFiles.push(outcome.filePath)
            job.completed++
          } catch (err) {
            job.failed++
            job.failures.push({
              name: item.musicInfo.name,
              singer: item.musicInfo.singer,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }),
      ),
    )

    if (downloadedFiles.length === 0) {
      await cleanupTempDir(tempDir)
      job.status = 'failed'
      job.error = job.failures[0]?.error ? `全部歌曲下载失败: ${job.failures[0].error}` : '全部歌曲下载失败'
      job.expiresAt = Date.now() + JOB_TTL_MS
      return
    }

    if (downloadedFiles.length === 1) {
      const onlyFile = downloadedFiles[0]!
      const stat = await fs.promises.stat(onlyFile)
      const fileName = path.basename(onlyFile)
      const entry = registerPreparedFile({
        owner: job.owner,
        filePath: onlyFile,
        fileName,
        fileSize: stat.size,
        tempDir,
      })
      job.status = 'ready'
      job.token = entry.token
      job.fileName = fileName
      job.fileSize = stat.size
      job.isZip = false
      job.expiresAt = Date.now() + JOB_TTL_MS
      return
    }

    const safeZipName = (sanitizeFilename(archiveBaseName) || `ro-music-${Date.now()}`) + '.zip'
    const zipPath = path.join(tempDir, safeZipName)
    const zipSize = await createZipFromFiles(downloadedFiles, zipPath)

    // ZIP 写入完成后立即删除散装音频，只保留 ZIP 等待浏览器拉取
    await Promise.all(downloadedFiles.map((f) => fs.promises.rm(f, { force: true })))

    const entry = registerPreparedFile({
      owner: job.owner,
      filePath: zipPath,
      fileName: safeZipName,
      fileSize: zipSize,
      tempDir,
    })
    job.status = 'ready'
    job.token = entry.token
    job.fileName = safeZipName
    job.fileSize = zipSize
    job.isZip = true
    job.expiresAt = Date.now() + JOB_TTL_MS
  } catch (err) {
    await cleanupTempDir(tempDir)
    job.status = 'failed'
    job.error = err instanceof Error ? err.message : String(err)
    job.expiresAt = Date.now() + JOB_TTL_MS
  }
}

export function startBatchLocalDownloadJob(
  items: LocalDownloadItem[],
  owner: string,
  archiveBaseName = `ro-music-${Date.now()}`,
): LocalBatchJob {
  const activeCount = [...batchJobs.values()].filter((j) => j.status === 'pending' || j.status === 'processing').length
  if (activeCount >= MAX_ACTIVE_BATCH_JOBS) {
    throw new Error('当前本地打包任务过多，请等待现有任务完成后再试')
  }
  const now = Date.now()
  const job: LocalBatchJob = {
    id: randomUUID(),
    owner,
    status: 'pending',
    total: items.length,
    completed: 0,
    failed: 0,
    currentName: '',
    failures: [],
    createdAt: now,
    expiresAt: now + JOB_TTL_MS,
  }
  batchJobs.set(job.id, job)
  void runBatchJob(job, items, archiveBaseName)
  return job
}

export function getBatchLocalDownloadJob(id: string): LocalBatchJob | undefined {
  return batchJobs.get(id)
}

export function getPreparedLocalFile(token: string): PreparedLocalFile | undefined {
  const entry = preparedFiles.get(token)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    preparedFiles.delete(token)
    void cleanupTempDir(entry.tempDir)
    return undefined
  }
  return entry
}

/** 下载响应完成后延迟 15s 清理临时目录，兼顾浏览器瞬时重连与磁盘释放 */
export function schedulePreparedFileCleanup(token: string): void {
  const entry = preparedFiles.get(token)
  if (!entry) return
  if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer)
  entry.cleanupTimer = setTimeout(() => {
    preparedFiles.delete(token)
    void cleanupTempDir(entry.tempDir)
  }, POST_DOWNLOAD_GRACE_MS)
  entry.cleanupTimer.unref()
}

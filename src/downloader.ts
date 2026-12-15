import { randomUUID } from 'node:crypto'
import { createWriteStream, unlinkSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import pLimit from 'p-limit'
import { fetch, ProxyAgent } from 'undici'

const CHUNK_SIZE = 5 * 1024 * 1024
const CONCURRENCY = 20
const RETRY_LIMIT = 3

export interface DownloadProgress {
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
  /** One-based playback attempt for SABR downloads. */
  attempt?: number
}

export async function downloadVideoParallel(
  url: string,
  proxy?: string,
  signal?: AbortSignal,
  onProgressCallback: ((progress: DownloadProgress) => void) | null = null,
  customHeaders: Record<string, string> = {}
): Promise<string | null> {
  const tempFileName = `download_${randomUUID()}.mp4`
  const filePath = path.join(os.tmpdir(), tempFileName)
  const dispatcher = proxy ? new ProxyAgent(proxy) : undefined

  const baseHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Origin': 'https://www.youtube.com',
    'Referer': 'https://www.youtube.com/',
    ...customHeaders
  }

  const cleanupTempFile = () => {
    try {
      unlinkSync(filePath)
    } catch (e) {
      // Ignore errors if file doesn't exist
    }
  }

  process.on('SIGINT', cleanupTempFile)
  process.on('SIGTERM', cleanupTempFile)
  process.on('exit', cleanupTempFile)

  try {
    let progress = 0
    const limit = pLimit(CONCURRENCY)
    let fileHandle: fs.FileHandle | null = null

    async function downloadAndWriteChunk(start: number, end: number, chunkIndex: number, retryCount: number = 0): Promise<void> {
      try {
        const response = await fetch(url, {
          headers: { ...baseHeaders, Range: `bytes=${start}-${end}` },
          signal: signal || AbortSignal.timeout(30000),
          dispatcher
        } as any)
        if (!response.ok) {
          throw new Error(`HTTP error ${response.status} for chunk ${chunkIndex}`)
        }
        const arrayBuffer = await response.arrayBuffer()
        const buffer = Buffer.from(arrayBuffer)
        if (fileHandle) {
          await fileHandle.write(buffer, 0, buffer.length, start)
        }
      } catch (error: any) {
        if (retryCount >= RETRY_LIMIT) {
          throw new Error(`Chunk ${chunkIndex} failed after ${RETRY_LIMIT} retries: ${error.message}`)
        }
        // Back off between attempts: the CDN drops connections when many chunks are
        // requested at once, and retrying immediately just reproduces the failure.
        await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** retryCount))
        return downloadAndWriteChunk(start, end, chunkIndex, retryCount + 1)
      }
    }

    try {
      const headResponse = await fetch(url, {
        method: 'HEAD',
        headers: { ...baseHeaders, 'Accept-Encoding': 'identity' },
        dispatcher
      } as any)

      if (!headResponse.ok) {
        throw new Error(`Server response: ${headResponse.status}`)
      }

      const acceptRanges = headResponse.headers.get('accept-ranges') === 'bytes'
      const totalSize = Number.parseInt(String(headResponse.headers.get('content-length')), 10)

      if (!acceptRanges || Number.isNaN(totalSize)) {
        console.log(`[Downloader] Range not supported or unknown size. Using fallback streaming...`)
        const response = await fetch(url, { headers: baseHeaders, dispatcher, signal } as any)
        if (!response.ok || !response.body)
          throw new Error(`Fallback HTTP Error: ${response.status}`)

        await pipeline(Readable.fromWeb(response.body as any), createWriteStream(filePath), { signal })
        return filePath
      }

      fileHandle = await fs.open(filePath, 'w')
      const totalChunks = Math.ceil(totalSize / CHUNK_SIZE)
      const downloadTasks = []
      let downloadedCount = 0

      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE
        const end = Math.min(start + CHUNK_SIZE - 1, totalSize - 1)

        const task = limit(async () => {
          await downloadAndWriteChunk(start, end, i)
          downloadedCount++
          const percent = Math.ceil((downloadedCount / totalChunks) * 100)
          const downloadedBytes = Math.min(downloadedCount * CHUNK_SIZE, totalSize)

          if (onProgressCallback && percent !== progress) {
            progress = percent
            try {
              onProgressCallback({ percent, downloadedBytes, totalBytes: totalSize })
            } catch (cbError) {
              console.error(cbError)
            }
          }
        })
        downloadTasks.push(task)
      }

      await Promise.all(downloadTasks)
      await fileHandle.close()

      return filePath
    } catch (error: any) {
      console.error(`[Downloader] Failed to process ${url}:`, error.message)
      if (fileHandle) {
        await fileHandle.close().catch(() => {})
      }
      // One dropped connection should not cost the whole file: retry it over a single
      // connection (the chunked path uses many sockets, which the CDN can reset).
      try {
        console.error('[Downloader] Falling back to a single connection...')
        const response = await fetch(url, { headers: baseHeaders, dispatcher, signal } as any)
        if (!response.ok || !response.body) {
          throw new Error(`Fallback HTTP Error: ${response.status}`)
        }
        await pipeline(Readable.fromWeb(response.body as any), createWriteStream(filePath), { signal })
        return filePath
      } catch (fallbackError: any) {
        console.error(`[Downloader] Fallback failed: ${fallbackError.message}`)
      }
      await fs.unlink(filePath).catch(() => {})
      return null
    }
  } catch (err: any) {
    await fs.unlink(filePath).catch(() => {})
    const errStr = err instanceof Error ? err.stack || err.message : String(err)
    console.error(`[Downloader] Critical Error:\n${errStr}`)
    throw err
  } finally {
    process.off('SIGINT', cleanupTempFile)
    process.off('SIGTERM', cleanupTempFile)
    process.off('exit', cleanupTempFile)
  }
}

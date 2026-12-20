import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PassThrough } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'

export class RetryPlayback extends Error {}

type Transfer = (file: WriteStream, signal: AbortSignal, attempt: number, received: (bytes: number) => void) => Promise<void>

// Restart a failed session in a truncated file. Never replay a partial track to the caller.
export async function deliverTrack(output: PassThrough, expected: number | null, signal: AbortSignal | undefined,
    transfer: Transfer) {
    signal?.throwIfAborted()
    if (output.destroyed) return
    const cancel = new AbortController()
    const stop = () => cancel.abort()
    const active = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal
    output.once('close', stop)
    const directory = await mkdtemp(join(tmpdir(), 'untube-sabr-'))
    const path = join(directory, 'track')
    try {
        for (let attempt = 1; ; attempt++) {
            active.throwIfAborted()
            const session = new AbortController()
            const file = createWriteStream(path, { signal: active, flags: 'w', mode: 0o600 })
            const closed = finished(file, { cleanup: true }).catch(error => error)
            try {
                let downloadedBytes = 0
                let lastPercent = 0
                let lastUpdate = Date.now()
                const totalBytes = expected && expected > 0 ? expected : null
                const report = (percent: number | null) => {
                    if (active.aborted) return
                    try {
                        output.emit('progress', { percent, downloadedBytes, totalBytes, attempt })
                    } catch (error) {
                        console.error(error)
                    }
                }
                report(totalBytes ? 0 : null)
                active.throwIfAborted()
                await transfer(file, AbortSignal.any([active, session.signal]), attempt, bytes => {
                    downloadedBytes += bytes
                    // Reserve 100% for the verified file, even if the last chunk arrived.
                    if (totalBytes) {
                        const percent = Math.min(99, Math.floor(downloadedBytes * 100 / totalBytes))
                        if (percent === lastPercent) return
                        lastPercent = percent
                        report(percent)
                    } else if (Date.now() - lastUpdate >= 250) {
                        lastUpdate = Date.now()
                        report(null)
                    }
                })
                const error = await closed
                if (error) throw error
                const { size } = await stat(path)
                if (!size || (expected && size !== expected)) {
                    throw new RetryPlayback(`Incomplete SABR track: received ${size} bytes, expected ${expected ?? 'non-empty media'}`)
                }
                downloadedBytes = size
                report(100)
                break
            } catch (error) {
                active.throwIfAborted()
                if (!(error instanceof RetryPlayback) || attempt >= 3) throw error
            } finally {
                session.abort()
                file.destroy()
                await closed
            }
        }
        output.off('close', stop)
        await pipeline(createReadStream(path), output, { signal: active })
    } finally {
        output.off('close', stop)
        await rm(directory, { recursive: true, force: true })
    }
}

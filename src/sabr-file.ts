import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PassThrough } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'

export class RetryPlayback extends Error {}

type Transfer = (file: WriteStream, signal: AbortSignal, attempt: number) => Promise<void>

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
            const file = createWriteStream(path, { signal: active, flags: 'w', mode: 0o600 })
            const closed = finished(file, { cleanup: true }).catch(error => error)
            try {
                await transfer(file, active, attempt)
                const error = await closed
                if (error) throw error
                const { size } = await stat(path)
                if (!size || (expected && size !== expected)) {
                    throw new RetryPlayback(`Incomplete SABR track: received ${size} bytes, expected ${expected ?? 'non-empty media'}`)
                }
                break
            } catch (error) {
                active.throwIfAborted()
                if (!(error instanceof RetryPlayback) || attempt >= 3) throw error
            } finally {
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

import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable, type PassThrough } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'

export class RetryPlayback extends Error {}

export interface TransferHooks {
    isPaused?: () => boolean
    onDrain?: (listener: () => void) => () => void
}

export type Transfer<S extends Writable = Writable> = (
    sink: S,
    signal: AbortSignal,
    attempt: number,
    received: (bytes: number) => void,
    hooks?: TransferHooks
) => Promise<void>

function bindOutputAbort(output: PassThrough, signal: AbortSignal | undefined) {
    const cancel = new AbortController()
    const stop = () => cancel.abort()
    const active = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal
    output.once('close', stop)
    return { active, unbind: () => output.off('close', stop) }
}

function createProgressTracker(output: PassThrough, expected: number | null, active: AbortSignal, attempt: number) {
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
    return {
        report,
        setBytes: (bytes: number) => { downloadedBytes = bytes },
        onChunk: (bytes: number) => {
            downloadedBytes += bytes
            // Reserve 100% for the verified track, even if the last chunk arrived.
            if (totalBytes) {
                const percent = Math.min(99, Math.floor(downloadedBytes * 100 / totalBytes))
                if (percent === lastPercent) return
                lastPercent = percent
                report(percent)
            } else if (Date.now() - lastUpdate >= 250) {
                lastUpdate = Date.now()
                report(null)
            }
        }
    }
}

function assertCompleteTrack(size: number, expected: number | null) {
    if (!size || (expected && size !== expected)) {
        throw new RetryPlayback(`Incomplete SABR track: received ${size} bytes, expected ${expected ?? 'non-empty media'}`)
    }
}

// Restart a failed session in a truncated file. Never replay a partial track to the caller.
export async function deliverTrack(output: PassThrough, expected: number | null, signal: AbortSignal | undefined,
    transfer: Transfer<WriteStream>) {
    signal?.throwIfAborted()
    if (output.destroyed) return
    const { active, unbind } = bindOutputAbort(output, signal)
    const directory = await mkdtemp(join(tmpdir(), 'untube-sabr-'))
    const path = join(directory, 'track')
    try {
        for (let attempt = 1; ; attempt++) {
            active.throwIfAborted()
            const session = new AbortController()
            const file = createWriteStream(path, { signal: active, flags: 'w', mode: 0o600 })
            const closed = finished(file, { cleanup: true }).catch(error => error)
            try {
                const tracker = createProgressTracker(output, expected, active, attempt)
                active.throwIfAborted()
                await transfer(file, AbortSignal.any([active, session.signal]), attempt, tracker.onChunk)
                const error = await closed
                if (error) throw error
                const { size } = await stat(path)
                assertCompleteTrack(size, expected)
                tracker.setBytes(size)
                tracker.report(100)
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
        unbind()
        await pipeline(createReadStream(path), output, { signal: active })
    } finally {
        unbind()
        await rm(directory, { recursive: true, force: true })
    }
}

// Forward media directly to the output stream; only retry before any byte has been emitted.
export async function deliverStream(output: PassThrough, expected: number | null, signal: AbortSignal | undefined,
    transfer: Transfer<Writable>) {
    signal?.throwIfAborted()
    if (output.destroyed) return
    const { active, unbind } = bindOutputAbort(output, signal)
    try {
        for (let attempt = 1; ; attempt++) {
            active.throwIfAborted()
            const session = new AbortController()
            let emittedBytes = 0
            let waitingDrain = false
            const drainListeners = new Set<() => void>()
            const sink = new Writable({
                highWaterMark: 1,
                write(chunk, encoding, callback) {
                    if (output.destroyed || active.aborted) {
                        callback(new Error('Stream closed'))
                        return
                    }
                    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
                    emittedBytes += buffer.byteLength
                    if (output.write(buffer)) {
                        callback()
                        return
                    }
                    waitingDrain = true
                    const cleanup = () => {
                        waitingDrain = false
                        output.off('drain', onDrain)
                        output.off('close', onClose)
                        output.off('error', onError)
                    }
                    const onDrain = () => {
                        cleanup()
                        for (const listener of drainListeners) listener()
                        callback()
                    }
                    const onClose = () => {
                        cleanup()
                        callback(new Error('Stream closed'))
                    }
                    const onError = (error: Error) => {
                        cleanup()
                        callback(error)
                    }
                    output.once('drain', onDrain)
                    output.once('close', onClose)
                    output.once('error', onError)
                }
            })
            const closed = finished(sink, { cleanup: true }).catch(error => error)
            try {
                const tracker = createProgressTracker(output, expected, active, attempt)
                active.throwIfAborted()
                await transfer(sink, AbortSignal.any([active, session.signal]), attempt, tracker.onChunk, {
                    isPaused: () => waitingDrain,
                    onDrain: listener => {
                        drainListeners.add(listener)
                        return () => drainListeners.delete(listener)
                    }
                })
                const error = await closed
                if (error) throw error
                assertCompleteTrack(emittedBytes, expected)
                tracker.setBytes(emittedBytes)
                tracker.report(100)
                break
            } catch (error) {
                active.throwIfAborted()
                if (emittedBytes > 0 || !(error instanceof RetryPlayback) || attempt >= 3) throw error
            } finally {
                session.abort()
                sink.destroy()
                await closed
            }
        }
        unbind()
        if (!output.destroyed) output.end()
    } finally {
        unbind()
    }
}

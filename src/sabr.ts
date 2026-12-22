import { SabrStream, type SabrStreamConfig } from 'googlevideo/sabr-stream'
import type { SabrFormat } from 'googlevideo/shared-types'
import { buildSabrFormat, EnabledTrackTypes } from 'googlevideo/utils'
import { Readable, type PassThrough, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fetch as undiciFetch, Headers as UndiciHeaders, ProxyAgent } from 'undici'
import { deliverStream, deliverTrack, RetryPlayback, type Transfer } from './sabr-file.js'
import type { SabrMinter } from './pot/sabr.js'
import type { YouTubeFormat } from './index.js'

type Session = Omit<SabrStreamConfig, 'fetchFunction'> & {
    userAgent: string
    cookie?: string
    isPostLiveDvr?: boolean
}
const tracks = new WeakMap<YouTubeFormat, { session: Session, index: number }>()

// Keep playback credentials out of serialized VideoInfo and preserve duplicate itags.
export function registerSabr(formats: YouTubeFormat[], raw: Parameters<typeof buildSabrFormat>[0][], config: Omit<Session, 'formats'>) {
    if (formats.length !== raw.length) throw new Error('SABR format metadata mismatch')
    const session = { ...config, formats: raw.map(buildSabrFormat) }
    formats.forEach((format, index) => {
        format.protocol = 'sabr'
        format.url = config.serverAbrStreamingUrl
        tracks.set(format, { session, index })
    })
}

function lookup(format: YouTubeFormat) {
    const track = tracks.get(format)
    if (!track) throw new Error('Missing SABR playback context')
    return { session: track.session, selected: track.session.formats[track.index]! }
}

function sameTrack(a: SabrFormat, b: SabrFormat) {
    return a.itag === b.itag && a.audioTrackId === b.audioTrackId && a.isDrc === b.isDrc &&
        a.isVb === b.isVb && a.xtags === b.xtags && a.mimeType === b.mimeType &&
        a.contentLength === b.contentLength
}

type Delivery<S extends Writable> = (output: PassThrough, expected: number | null, signal: AbortSignal | undefined, transfer: Transfer<S>) => Promise<void>

async function runSabr<S extends Writable>(format: YouTubeFormat, output: PassThrough, proxy: string | undefined,
    signal: AbortSignal | undefined, refresh: (signal: AbortSignal) => Promise<YouTubeFormat[]>, deliver: Delivery<S>) {
    const initial = lookup(format)
    const wanted = initial.selected
    const dispatcher = proxy ? new ProxyAgent(proxy) : undefined
    const refreshed = async (active: AbortSignal) => {
        let formats: YouTubeFormat[]
        try {
            formats = await refresh(active)
        } catch (error) {
            active.throwIfAborted()
            throw new RetryPlayback('Failed to refresh SABR playback session', { cause: error })
        }
        const fresh = formats.map(lookup).find(({ selected }) => sameTrack(selected, wanted))
        if (!fresh) throw new Error('Selected SABR track changed during retry')
        return fresh
    }
    try {
        await deliver(output, format.filesize, signal, async (sink, active, attempt, received, hooks) => {
            const track = attempt > 1 ? await refreshed(active) : initial
            const { session, selected } = track
            let minter: SabrMinter | undefined
            const mint = async () => {
                try {
                    minter ??= await (await import('./pot/sabr.js')).createSabrMinter(
                        session.videoId, active, dispatcher, session.cookie)
                    return await minter.mint()
                } catch (error) {
                    active.throwIfAborted()
                    throw new RetryPlayback('Failed to mint SABR playback token', { cause: error })
                }
            }
            let initialTokenBytes: Uint8Array | undefined
            let poToken: string
            if (session.poToken) {
                poToken = session.poToken
                initialTokenBytes = new Uint8Array(Buffer.from(poToken, 'base64url'))
            } else {
                initialTokenBytes = await mint()
                poToken = Buffer.from(initialTokenBytes).toString('base64url')
            }
            active.throwIfAborted()
            let failure: Error | undefined
            const fail = (error: Error) => {
                failure ??= error
                sink.destroy(failure)
            }
            let sabr: SabrStream
            try {
                sabr = new SabrStream({
                    ...session, poToken,
                    fetchFunction: (url, init) => {
                        const headers = new UndiciHeaders(init?.headers as Record<string, string> | undefined)
                        headers.set('user-agent', session.userAgent)
                        headers.set('origin', 'https://www.youtube.com')
                        return undiciFetch(url as unknown as string | URL, { ...init, headers, dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as ReturnType<typeof fetch>
                    },
                    callbacks: {
                        onMintPoToken: async () => {
                            // SabrStream asks for a token as soon as playback starts; answer that
                            // first call with the token the first request already carries.
                            if (initialTokenBytes) {
                                const token = initialTokenBytes
                                initialTokenBytes = undefined
                                return token
                            }
                            try {
                                if (!session.poToken) return await mint()
                                const fresh = await refreshed(active)
                                if (!fresh.session.poToken) throw new Error('Missing refreshed SABR token')
                                return new Uint8Array(Buffer.from(fresh.session.poToken, 'base64url'))
                            } catch (error) {
                                // googlevideo logs callback errors and continues with the old token.
                                fail(new RetryPlayback('Failed to renew SABR playback token', { cause: error }))
                                throw error
                            }
                        },
                        onReloadPlayerResponse: async () => {
                            const fresh = await refreshed(active)
                            return {
                                serverAbrStreamingUrl: fresh.session.serverAbrStreamingUrl,
                                videoPlaybackUstreamerConfig: fresh.session.videoPlaybackUstreamerConfig
                            }
                        }
                    }
                })
            } catch (error) {
                minter?.close()
                throw error
            }
            let receivedEnd = false
            sabr.on('trackStateUpdate', tracks => {
                receivedEnd = (selected.hasAudio ? tracks.audio : tracks.video).endOfStreamReached
            })
            sabr.on('error', error => fail(new RetryPlayback('SABR transfer failed', { cause: error })))
            // googlevideo emits protection status before checking the token generation.
            // Let it handle stale responses and bounded re-attestation in this session.
            let idle: NodeJS.Timeout | undefined
            let unlistenDrain: (() => void) | undefined
            try {
                const isPostLiveDvr = session.isPostLiveDvr === true
                const { audioStream, videoStream } = sabr.start(selected.hasAudio
                    ? { isPostLiveDvr, enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY, audioFormat: selected }
                    : {
                        isPostLiveDvr, videoFormat: selected,
                        audioFormat: formats => {
                            const audio = formats.filter(f => f.mimeType?.startsWith('audio/') && !f.isDrc)
                            const pool = audio.length > 0
                                ? audio
                                : formats.filter(f => f.mimeType?.startsWith('audio/'))
                            if (pool.length === 0) return undefined
                            return pool.reduce((lowest, next) =>
                                (next.bitrate ?? 0) < (lowest.bitrate ?? 0) ? next : lowest)
                        }
                    })
                // Cancelling the companion audio would also cancel the video.
                type WebStream = Parameters<typeof Readable.fromWeb>[0]
                if (!selected.hasAudio) Readable.fromWeb(audioStream as WebStream).on('error', fail).resume()
                const source = Readable.fromWeb((selected.hasAudio ? audioStream : videoStream) as WebStream)
                // A request can keep returning control messages without any selected media.
                const armIdle = () => {
                    clearTimeout(idle)
                    idle = setTimeout(() => {
                        if (!hooks?.isPaused?.()) fail(new RetryPlayback('No SABR media received for 90 seconds'))
                    }, 90_000)
                }
                armIdle()
                unlistenDrain = hooks?.onDrain?.(armIdle)
                source.on('data', (chunk: Buffer) => {
                    try {
                        idle?.refresh()
                        received(chunk.byteLength)
                    } catch (error) {
                        source.destroy(error as Error)
                    }
                })
                await pipeline(source, sink, { signal: active })
                if (failure) throw failure
                if (!receivedEnd) throw new RetryPlayback('Missing final SABR segment')
            } catch (error) {
                throw failure ?? error
            } finally {
                clearTimeout(idle)
                unlistenDrain?.()
                try {
                    await sabr.abort()
                } finally {
                    minter?.close()
                }
            }
        })
    } finally {
        await dispatcher?.destroy()
    }
}

export async function downloadSabr(format: YouTubeFormat, output: PassThrough, proxy: string | undefined,
    signal: AbortSignal | undefined, refresh: (signal: AbortSignal) => Promise<YouTubeFormat[]>) {
    return runSabr(format, output, proxy, signal, refresh, deliverTrack)
}

export async function streamSabr(format: YouTubeFormat, output: PassThrough, proxy: string | undefined,
    signal: AbortSignal | undefined, refresh: (signal: AbortSignal) => Promise<YouTubeFormat[]>) {
    return runSabr(format, output, proxy, signal, refresh, deliverStream)
}

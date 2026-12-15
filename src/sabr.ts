import { SabrStream, type SabrStreamConfig } from 'googlevideo/sabr-stream'
import { buildSabrFormat, EnabledTrackTypes } from 'googlevideo/utils'
import { Readable, type PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ProxyAgent } from 'undici'
import { deliverTrack, RetryPlayback } from './sabr-file.js'
import type { YouTubeFormat } from './index.js'

type Session = Omit<SabrStreamConfig, 'fetchFunction'> & { userAgent: string }
const tracks = new WeakMap<YouTubeFormat, { session: Session, index: number }>()

// Keep playback credentials out of serialized VideoInfo and preserve duplicate itags.
export function registerSabr(formats: YouTubeFormat[], raw: Parameters<typeof buildSabrFormat>[0][], config: Omit<Session, 'formats'>) {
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

export async function downloadSabr(format: YouTubeFormat, output: PassThrough, proxy: string | undefined,
    signal: AbortSignal | undefined, refresh: (signal: AbortSignal) => Promise<YouTubeFormat[]>) {
    const initial = lookup(format)
    const wanted = initial.selected
    const dispatcher = proxy ? new ProxyAgent(proxy) : undefined
    try {
        await deliverTrack(output, format.filesize, signal, async (file, active, attempt, received) => {
            let track = initial
            if (attempt > 1) {
                const fresh = (await refresh(active)).map(lookup).find(({ selected: f }) =>
                    f.itag === wanted.itag && f.audioTrackId === wanted.audioTrackId &&
                    f.isDrc === wanted.isDrc && f.mimeType === wanted.mimeType &&
                    f.contentLength === wanted.contentLength)
                if (!fresh) throw new Error('Selected SABR track changed during retry')
                track = fresh
            }
            const { session, selected } = track
            const poToken = session.poToken ??
                await (await import('./pot/sabr.js')).mintSabrToken(session.videoId, active, dispatcher)
            active.throwIfAborted()
            const sabr = new SabrStream({
                ...session, poToken,
                fetchFunction: (url, init) => {
                    const headers = new Headers(init?.headers)
                    headers.set('user-agent', session.userAgent)
                    headers.set('origin', 'https://www.youtube.com')
                    return fetch(url, { ...init, headers, dispatcher } as RequestInit)
                }
            })
            let receivedEnd = false
            sabr.on('trackStateUpdate', tracks => {
                receivedEnd = (selected.hasAudio ? tracks.audio : tracks.video).endOfStreamReached
            })
            let failure: Error | undefined
            const fail = (error: Error) => {
                failure ??= error
                file.destroy(failure)
            }
            sabr.on('error', error => fail(new RetryPlayback('SABR transfer failed', { cause: error })))
            sabr.on('streamProtectionStatusUpdate', ({ status }) => {
                if (status === 3) fail(new RetryPlayback('SABR playback rejected'))
            })
            try {
                const { audioStream, videoStream } = sabr.start(selected.hasAudio
                    ? { isPostLiveDvr: false, enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY, audioFormat: selected }
                    : {
                        isPostLiveDvr: false, videoFormat: selected,
                        audioFormat: formats => formats.reduce((lowest, next) =>
                            next.bitrate < lowest.bitrate ? next : lowest)
                    })
                // Cancelling the companion audio would also cancel the video.
                type WebStream = Parameters<typeof Readable.fromWeb>[0]
                if (!selected.hasAudio) Readable.fromWeb(audioStream as WebStream).on('error', fail).resume()
                const source = Readable.fromWeb((selected.hasAudio ? audioStream : videoStream) as WebStream)
                source.on('data', (chunk: Buffer) => {
                    try {
                        received(chunk.byteLength)
                    } catch (error) {
                        source.destroy(error as Error)
                    }
                })
                await pipeline(source, file, { signal: active })
                if (failure) throw failure
                if (!receivedEnd) throw new RetryPlayback('Missing final SABR segment')
            } catch (error) {
                throw failure ?? error
            } finally {
                await sabr.abort()
            }
        })
    } finally {
        await dispatcher?.destroy()
    }
}

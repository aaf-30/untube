import { SabrStream, type SabrStreamConfig } from 'googlevideo/sabr-stream'
import { buildSabrFormat, EnabledTrackTypes } from 'googlevideo/utils'
import { Readable, type PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ProxyAgent } from 'undici'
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

export async function downloadSabr(format: YouTubeFormat, output: PassThrough, proxy?: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const track = tracks.get(format)
    if (!track) throw new Error('Missing SABR playback context')
    const { session, index } = track
    const selected = session.formats[index]!
    const dispatcher = proxy ? new ProxyAgent(proxy) : undefined
    try {
        const sabr = new SabrStream({
            ...session,
            fetchFunction: (url, init) => {
                const headers = new Headers(init?.headers)
                headers.set('user-agent', session.userAgent)
                headers.set('origin', 'https://www.youtube.com')
                const options = { ...init, headers, dispatcher }
                return fetch(url, options as RequestInit)
            }
        })
        sabr.on('error', error => output.destroy(error))
        const { audioStream, videoStream } = await sabr.start(selected.hasAudio
            ? { isPostLiveDvr: false, enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY, audioFormat: selected }
            : {
                isPostLiveDvr: false,
                videoFormat: selected,
                // This companion track is discarded, so minimize its network cost.
                audioFormat: formats => formats.reduce((lowest, next) =>
                    next.bitrate < lowest.bitrate ? next : lowest)
            })
        try {
            // SABR requires an audio companion when requesting video.
            if (!selected.hasAudio) Readable.fromWeb(audioStream).on('error', err => output.destroy(err)).resume()
            await pipeline(Readable.fromWeb(selected.hasAudio ? audioStream : videoStream), output, { signal })
        } finally {
            await sabr.abort()
        }
    } finally {
        await dispatcher?.destroy()
    }
}

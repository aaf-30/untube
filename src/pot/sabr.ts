// Adapted from tsukumijima/yt-dlp-sabr-googlevideo (MIT, see assets/yt-dlp-sabr-googlevideo-LICENSE.txt).
import { runInContext } from 'node:vm'
import { BotGuardClient } from 'bgutils-js/botguard'
import { buildURL, getHeaders, parseLooseJSON, USER_AGENT } from 'bgutils-js/utils'
import type { WebPoSignalOutput } from 'bgutils-js/shared-types'
import { fetch, type Dispatcher, type RequestInit } from 'undici'
import { loadJsdom } from './jsdom.js'

const home = 'https://www.youtube.com/'
const requestKey = 'O43z0dpjhgX20SCx4KAo'

interface Attestation {
    R?: { bgChallenge?: {
        globalName: string
        program: string
        interpreterUrl: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: string }
    } }
}

export interface SabrMinter {
    /** Mints a fresh video-bound token for the playback this minter belongs to. */
    mint(): Promise<Uint8Array>
    /** Releases the jsdom window and VM holding the BotGuard interpreter. */
    close(): void
}

/**
 * Creates a BotGuard minter for one playback. The minter stays alive so SabrStream can
 * replace the PO token when YouTube asks for re-attestation mid-stream. No changes to
 * Node's globals or watch cookies are made; a cookie string, when supplied, is only sent
 * to YouTube's own origins (never to the interpreter CDN or Google hosts).
 */
export async function createSabrMinter(videoId: string, signal: AbortSignal, dispatcher?: Dispatcher,
    cookie?: string): Promise<SabrMinter> {
    const { JSDOM, VirtualConsole } = await loadJsdom()
    async function request(url: URL | string, init: RequestInit = {}) {
        const host = new URL(url, home).hostname
        const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) }
        if (cookie && (host === 'youtube.com' || host.endsWith('.youtube.com'))) headers.cookie = cookie
        const response = await fetch(url, {
            ...init, headers, dispatcher, redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        })
        if (!response.ok) {
            await response.body?.cancel()
            throw new Error(`SABR session request failed (HTTP ${response.status})`)
        }
        return response
    }

    const page = await request(home, { headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-US,en;q=0.7' } })
    const html = await page.text()
    const config = html.match(/ytcfg\.set\((\{.+?\})\);/s)?.[1]
    const data = html.match(/window\.ytAtN\(\s*(\{[\s\S]*?\})\s*\)/)?.[1]
    if (!config || !data) throw new Error('Missing WEB session configuration for SABR')
    const challenge = (parseLooseJSON(data) as Attestation).R?.bgChallenge
    if (!challenge) throw new Error('Missing WEB playback challenge')
    const url = new URL(challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue, home)
    if (!['https://www.youtube.com', 'https://www.google.com', 'https://www.gstatic.com'].includes(url.origin)) {
        throw new Error('Unexpected WEB interpreter origin')
    }
    const source = await (await request(url)).text()
    const dom = new JSDOM('', { url: home, referrer: home, runScripts: 'outside-only', virtualConsole: new VirtualConsole() })
    try {
        const win = dom.window
        win.yt = { config_: JSON.parse(config) }
        runInContext(source, dom.getInternalVMContext(), { timeout: 5000 })
        const guard = await BotGuardClient.create({
            globalName: challenge.globalName, program: challenge.program, globalObject: win
        })
        const webPoSignalOutput: WebPoSignalOutput = []
        const snapshot = await guard.snapshot({ webPoSignalOutput })
        const create = webPoSignalOutput[0]
        if (!create) throw new Error('WEB playback minter unavailable')
        const response = await request(buildURL('GenerateIT', true), {
            method: 'POST', headers: getHeaders(), body: JSON.stringify([requestKey, snapshot])
        })
        const result = await response.json()
        if (!Array.isArray(result) || typeof result[0] !== 'string') throw new Error('Missing WEB integrity token')
        // The VM and Node have separate typed-array constructors.
        const mint = await create(win.Uint8Array.from(Buffer.from(result[0], 'base64url')))
        return {
            async mint() {
                const token = await mint(win.Uint8Array.from(Buffer.from(videoId)))
                if (!token?.byteLength) throw new Error('Empty SABR playback token')
                return new Uint8Array(token)
            },
            close() {
                dom.window.close()
            }
        }
    } catch (error) {
        dom.window.close()
        throw error
    }
}

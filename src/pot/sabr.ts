import type { Dispatcher } from 'undici'
import { createSandbox } from './sandbox/context.js'
import { installEnvironment, setHomeLocation } from './sandbox/env.js'
import { SandboxHttp } from './sandbox/net.js'
import { ORIGIN } from './ua.js'
import { parseBgChallenge, parseYtcfg } from './yt/playerConfig.js'
import { createMinter } from './yt/pot.js'

/** The only origins YouTube serves its BotGuard interpreter from. */
const INTERPRETER_ORIGINS = new Set(['https://www.youtube.com', 'https://www.google.com', 'https://www.gstatic.com'])

function assertInterpreterOrigin(url: string): void {
    let origin: string
    try {
        origin = new URL(url, ORIGIN).origin
    } catch {
        throw new Error('Unexpected WEB interpreter origin')
    }
    if (!INTERPRETER_ORIGINS.has(origin)) throw new Error('Unexpected WEB interpreter origin')
}

/**
 * Mints the content-bound PO token a SABR session needs.
 *
 * This runs YouTube's BotGuard interpreter in untube's own sandbox — the same path
 * `mintLocalPoToken` uses — rather than in jsdom. Beyond the shared tooling, jsdom cannot be
 * bundled: its XHR implementation resolves `./xhr-sync-worker.js` from disk at module load, which
 * fails in any `bun build`/esbuild bundle deployed without `node_modules`.
 */
export async function mintSabrToken(videoId: string, signal: AbortSignal, dispatcher?: Dispatcher): Promise<string> {
    const http = new SandboxHttp({ dispatcher, signal })
    http.jar.ensureConsent()
    const page = await http.send({ url: ORIGIN + '/', method: 'GET', headers: [], bodyB64: null })
    if (page.status < 200 || page.status >= 300) {
        throw new Error(`SABR session request failed (HTTP ${page.status})`)
    }
    const html = Buffer.from(page.bodyB64, 'base64').toString('utf8')
    const challenge = parseBgChallenge(html)
    if (!challenge) throw new Error('Missing WEB playback challenge')
    if (challenge.interpreterUrl) assertInterpreterOrigin(challenge.interpreterUrl)

    const sandbox = createSandbox({ http })
    try {
        installEnvironment(sandbox)
        setHomeLocation(sandbox)
        const minter = await createMinter(sandbox, http, challenge, parseYtcfg(html))
        // createMinter hands back standard base64; SABR tokens use websafe base64url (no padding).
        return Buffer.from(await minter.mint(videoId), 'base64').toString('base64url')
    } finally {
        sandbox.dispose()
    }
}

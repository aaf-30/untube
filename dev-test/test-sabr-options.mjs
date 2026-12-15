import assert from 'node:assert/strict'
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { chooseFormat, getVideoInfo, RawCookie } from '../dist/index.js'

const videos = [
    { format_id: '313', format_note: '2160p' },
    { format_id: '160', format_note: '144p' }
]
assert.equal(chooseFormat(videos, { quality: '160' }).format_id, '160')
assert.equal(chooseFormat(videos, { quality: '2160' }).format_id, '313')

const previous = getGlobalDispatcher()
const agent = new MockAgent()
agent.disableNetConnect()
setGlobalDispatcher(agent)
try {
    const videoId = 'jNQXAC9IVRw'
    const player = {
        videoDetails: { videoId },
        streamingData: {
            serverAbrStreamingUrl: 'https://example.org/playback',
            adaptiveFormats: [{ itag: 140, audioQuality: 'AUDIO_QUALITY_MEDIUM', mimeType: 'audio/mp4; codecs="mp4a.40.2"' }]
        },
        playerConfig: { mediaCommonConfig: { mediaUstreamerRequestConfig: { videoPlaybackUstreamerConfig: 'test' } } }
    }
    const youtube = agent.get('https://www.youtube.com')
    youtube.intercept({ path: '/watch?v=' + videoId }).reply(200,
        `ytcfg.set({"INNERTUBE_CLIENT_VERSION":"1","VISITOR_DATA":"test","LOGGED_IN":true,"DATASYNC_ID":"session"});ytInitialPlayerResponse = ${JSON.stringify(player)};`
    ).persist()
    youtube.intercept({ method: 'POST', path: /^\/youtubei\/v1\/player/ }).reply(200, player).times(6)
    const potProviderUrl = 'https://provider.test'
    agent.get(potProviderUrl).intercept({ method: 'POST', path: '/get_pot' }).reply(200, { poToken: 'test' })
    for (const options of [{}, { sabr: false }, { sabr: 'true' }, { client: 'web' }]) {
        await assert.rejects(getVideoInfo(videoId, { ...options, potProviderUrl }), /Soft-block detected.*SABR-only/)
    }
    agent.assertNoPendingInterceptors()
    const info = await getVideoInfo(videoId, { sabr: true, client: 'visionos', potProviderUrl })
    assert.equal(info._client, 'web')
    assert.equal(info.formats[0].protocol, 'sabr')
    assert.equal(info.logged_in, true)
    const cookies = new RawCookie(() => ['SAPISID', 'LOGIN_INFO'].map(name =>
        `.youtube.com\tTRUE\t/\tTRUE\t0\t${name}\ttest`).join('\n'), () => {})
    const direct = {
        ...player,
        streamingData: { adaptiveFormats: [{ ...player.streamingData.adaptiveFormats[0], url: 'https://cdn.test/video' }] }
    }
    agent.get('https://cdn.test').intercept({ path: /^\/video/ }).reply(206, 'x').persist()
    for (const [client, loggedOut, expected] of [
        ['visionos', false, false], ['mweb', false, true], ['mweb', true, false]
    ]) {
        let headers
        youtube.intercept({ method: 'POST', path: /^\/youtubei\/v1\/player/ }).reply(200, request => {
            headers = new Headers(request.headers)
            return { ...direct, responseContext: { mainAppWebResponseContext: { loggedOut } } }
        })
        const result = await getVideoInfo(videoId, { client, cookies, potProviderUrl })
        assert.equal(headers.has('cookie'), client === 'mweb')
        assert.equal(headers.has('authorization'), client === 'mweb')
        assert.equal(result.has_auth_cookies, true)
        assert.equal(result.watch_logged_in, true)
        assert.equal(result.logged_in, expected)
    }
    console.log('SABR and playback session checks passed')
} finally {
    setGlobalDispatcher(previous)
    await agent.close()
}

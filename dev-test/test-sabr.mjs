// Live integration test. Run after building, optionally with a Netscape cookie file.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import untube, { RawCookie } from '../dist/index.js'

const id = 'jNQXAC9IVRw'
const path = process.argv[2]
const cookies = path ? new RawCookie(() => readFileSync(path, 'utf8'), () => {}) : undefined
try {
    for (const format of ['140', '160']) {
        const stream = untube(id, { sabr: true, format, cookies, signal: AbortSignal.timeout(60000) })
        let selected
        stream.once('info', (info, track) => {
            selected = track
            console.log(info._client, 'logged in', info.logged_in, track.protocol, track.format_id)
        })
        const chunks = []
        for await (const chunk of stream) chunks.push(chunk)
        const media = Buffer.concat(chunks)
        assert.equal(selected.protocol, 'sabr')
        assert.equal(selected.format_id, format)
        assert.equal(media.toString('ascii', 4, 8), 'ftyp')
        assert.ok(media.includes(Buffer.from('mdat')))
        assert.ok(media.includes(Buffer.from(format === '140' ? 'soun' : 'vide')))
        console.log(format, media.length, 'bytes')
    }
} finally {
    await untube.closeMinter()
}

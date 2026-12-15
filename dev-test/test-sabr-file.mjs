// Live test for native SABR. FFprobe is used only for verification.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createWriteStream, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import untube, { RawCookie } from '../dist/index.js'

const path = process.argv[2]
const cookies = path ? new RawCookie(() => readFileSync(path, 'utf8'), () => {}) : undefined
const directory = await mkdtemp(join(tmpdir(), 'untube-test-'))
try {
    for (const [format, kind] of [['140', 'audio'], ['160', 'video']]) {
        const file = join(directory, kind)
        const stream = untube('aqz-KE-bpKQ', {
            sabr: true, format, cookies, signal: AbortSignal.timeout(300_000)
        })
        let track, loggedIn
        stream.once('info', (info, selected) => { track = selected; loggedIn = info.logged_in })
        await pipeline(stream, createWriteStream(file))
        const probe = JSON.parse(execFileSync('ffprobe', [
            '-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,nb_read_packets:format=size,duration',
            '-of', 'json', file
        ], { encoding: 'utf8' }))
        assert.deepEqual(probe.streams.map(s => s.codec_type), [kind])
        assert.ok(Number(probe.streams[0].nb_read_packets) > 0)
        assert.equal(track.format_id, format)
        assert.equal(Number(probe.format.size), track.filesize)
        assert.ok(Math.abs(Number(probe.format.duration) - 635) < 1)
        // A truncated fragmented MP4 can still advertise its original duration.
        const timestamps = execFileSync('ffprobe', [
            '-v', 'error', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file
        ], { encoding: 'utf8' }).trim().split('\n')
        const lastTimestamp = Number(timestamps.at(-1))
        assert.ok(Math.abs(lastTimestamp - 635) < 1)
        console.log(kind, probe.format, { lastTimestamp, loggedIn })
    }
} finally {
    await rm(directory, { recursive: true, force: true })
    await untube.closeMinter()
}

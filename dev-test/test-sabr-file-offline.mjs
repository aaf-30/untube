import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { PassThrough } from 'node:stream'
import { deliverTrack, RetryPlayback } from '../dist/sabr-file.js'

for (const scenario of ['complete', 'short', 'retry', 'rejected', 'cancel', 'closed', 'disk']) {
    const controller = new AbortController()
    let directory
    let attempts = 0
    const output = new PassThrough()
    const chunks = []
    output.on('data', chunk => chunks.push(chunk))
    const task = deliverTrack(output, 4, controller.signal, async (file, signal, attempt) => {
        attempts++
        directory = dirname(file.path)
        assert.equal(chunks.length, 0)
        if (scenario === 'disk') throw new Error('disk failure')
        if (scenario === 'rejected' || (scenario === 'retry' && attempt === 1)) {
            file.write('incomplete')
            throw new RetryPlayback('rejected')
        }
        if (scenario === 'cancel' || scenario === 'closed') {
            if (scenario === 'cancel') controller.abort()
            else output.destroy()
            await new Promise(resolve => setImmediate(resolve))
            signal.throwIfAborted()
        }
        file.end(scenario === 'short' || (scenario === 'retry' && attempt === 2) ? '123' : 'abcd')
    })
    if (scenario === 'complete' || scenario === 'retry') {
        await task
        assert.equal(Buffer.concat(chunks).toString(), 'abcd')
    } else {
        await assert.rejects(task, {
            short: /Incomplete/, rejected: /rejected/, disk: /disk failure/, cancel: /aborted/, closed: /aborted/
        }[scenario])
        assert.equal(chunks.length, 0)
    }
    assert.equal(attempts, ['retry', 'short', 'rejected'].includes(scenario) ? 3 : 1)
    assert.ok(directory && !existsSync(directory))
}
console.log('Native single-track retries, validation, cancellation and cleanup passed')

import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'

const { fetchReportRows } = await createJiti(import.meta.url).import('../../lib/report-pagination.ts')
const baseUrl = 'http://127.0.0.1:9'
const headers = { apikey: 'fixture-key', Authorization: 'Bearer fixture-token' }
const makeRows = size => Array.from({ length: size }, (_, index) => ({ id: String(index) }))
const offsets = calls => calls.map(call => Number(call.url.searchParams.get('offset')))

function simulatePages(t, data, { cap = 1000, firstTotal = data.length, exposeRange = true, failAt } = {}) {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (input, options) => {
        const url = new URL(input)
        const requestHeaders = new Headers(options.headers)
        calls.push({ url, headers: requestHeaders })
        const offset = Number(url.searchParams.get('offset'))
        const limit = Number(url.searchParams.get('limit'))
        if (offset === failAt) return new Response('fixture database error', { status: 503 })
        const page = data.slice(offset, offset + Math.min(cap, limit))
        const total = requestHeaders.get('prefer') === 'count=estimated' ? firstTotal : '*'
        const range = page.length ? offset + '-' + (offset + page.length - 1) + '/' + total : '*/' + total
        return Response.json(page, { headers: exposeRange ? { 'Content-Range': range } : {} })
    })
    return calls
}

test('small report reads in one round trip and retains existing filters, projection and credentials', async t => {
    const data = makeRows(7)
    const calls = simulatePages(t, data)
    const endpoint = 'loanRequests?select=id,created_at,user_id&created_at=gte.2026-11-01T00:00:00Z&created_at=lte.2026-11-30T23:59:59Z'
    assert.deepEqual(await fetchReportRows(baseUrl, endpoint, headers), data)
    assert.equal(calls.length, 1)
    const { url, headers: sent } = calls[0]
    assert.equal(url.searchParams.get('order'), 'id.asc')
    assert.equal(url.searchParams.get('select'), 'id,created_at,user_id')
    assert.deepEqual(url.searchParams.getAll('created_at'), ['gte.2026-11-01T00:00:00Z', 'lte.2026-11-30T23:59:59Z'])
    assert.equal(sent.get('authorization'), 'Bearer fixture-token')
    assert.equal(sent.get('apikey'), 'fixture-key')
    assert.equal(sent.get('prefer'), 'count=estimated')
})

test('above-cap report uses all rows, including when the first count estimate understates the final size', async t => {
    const data = makeRows(1060)
    const calls = simulatePages(t, data, { firstTotal: 1001 })
    assert.deepEqual(await fetchReportRows(baseUrl, 'loanRequests?select=id', headers), data)
    assert.deepEqual(offsets(calls), [0, 1000, 1060])
    assert.deepEqual(calls.map(call => call.headers.get('prefer')), ['count=estimated', null, null])
})

test('server-truncated pages advance by rows received even without exposed range headers', async t => {
    const data = makeRows(7)
    const calls = simulatePages(t, data, { cap: 3, exposeRange: false })
    assert.deepEqual(await fetchReportRows(baseUrl, 'staff_activity_log?select=id&order=created_at.desc', headers), data)
    assert.deepEqual(offsets(calls), [0, 3, 6, 7])
    assert(calls.every(call => call.url.searchParams.get('order') === 'created_at.desc,id.asc'))
})

test('a later HTTP error rejects the entire report read instead of returning a partial list', async t => {
    const calls = simulatePages(t, makeRows(8), { cap: 3, failAt: 3 })
    await assert.rejects(fetchReportRows(baseUrl, 'equipment?select=id', headers), /Failed to fetch equipment\?select=id: fixture database error/)
    assert.deepEqual(offsets(calls), [0, 3])
})

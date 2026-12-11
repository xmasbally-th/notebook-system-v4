// Compare the old overview reads against the new RPC on a disposable PostgREST fixture.
// Usage: REPORT_FIXTURE_JWT=<synthetic approved-admin JWT> node scripts/integration/admin-report-overview-benchmark.mjs http://127.0.0.1:<port> [samples]
import assert from 'node:assert/strict'
import { createJiti } from 'jiti'

const localUrl = new URL(process.argv[2])
assert.equal(localUrl.protocol, 'http:')
assert.equal(localUrl.hostname, '127.0.0.1')
assert.equal(localUrl.pathname, '/')
assert(!localUrl.username && !localUrl.password)
assert(process.env.REPORT_FIXTURE_JWT, 'Set REPORT_FIXTURE_JWT for the disposable fixture')
const samples = Number(process.argv[3] ?? 20)
assert(Number.isInteger(samples) && samples >= 1)
const headers = { Authorization: 'Bearer ' + process.env.REPORT_FIXTURE_JWT }
const p_now = '2026-12-01T10:00:00.000Z'
const todayStart = new Date('2026-11-30T17:00:00.000Z')
const todayEnd = new Date('2026-12-01T17:00:00.000Z')

const jiti = createJiti(import.meta.url)
const { fetchReportRows } = await jiti.import('../../lib/report-pagination.ts')
const {
    calculateLoanStats, calculateReservationStats, calculateEquipmentStats,
    calculatePopularEquipment, calculateUserStats, getDueDate
} = await jiti.import('../../lib/reportDataProcessors.ts')

const nativeFetch = globalThis.fetch
let sample

// The disposable stack exposes PostgREST directly. Keep request headers, payloads,
// filters, response sizes and the application's paging behavior identical.
async function measuredFetch(input, options) {
    const url = new URL(input)
    assert.equal(url.origin, localUrl.origin)
    url.pathname = url.pathname.replace(/^\/rest\/v1\//, '/')
    const response = await nativeFetch(url, { ...options, redirect: 'error' })
    if (!sample) return response
    const body = await response.arrayBuffer()
    sample.requests += 1
    sample.responseBytes += body.byteLength
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function filter({ from, to }) {
    return `created_at=gte.${from}&created_at=lte.${to}`
}

function oldOverviewReads(range) {
    const dates = filter(range)
    return Promise.all([
        `loanRequests?select=id,status,created_at,start_date,end_date,return_time,returned_at,user_id,equipment_id&${dates}`,
        `reservations?select=id,status,created_at,user_id,equipment_id&${dates}`,
        'equipment?select=id,name,equipment_number,status,equipment_type_id,brand,model',
        'loanRequests?select=id,created_at,start_date,end_date,return_time,user_id,equipment_id,profiles!fk_loanrequests_profiles(first_name,last_name,email,avatar_url,department:departments(name)),equipment:equipment_id(name,equipment_number)&status=eq.approved',
        'profiles?status=eq.approved&select=id,email,first_name,last_name,avatar_url,department:departments(name),role,status',
        'equipment_types?select=id,name,icon&order=name.asc'
    ].map(endpoint => fetchReportRows(localUrl.origin, endpoint, headers)))
}

async function newOverview({ from: p_from, to: p_to }, auth = headers) {
    const response = await fetch(`${localUrl.origin}/rpc/get_admin_report_overview`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/vnd.pgrst.object+json' },
        body: JSON.stringify({ p_from, p_to, p_now })
    })
    if (!response.ok) throw new Error(`Overview RPC failed (${response.status}): ${await response.text()}`)
    return response.json()
}

async function assertParity(range, expectedLoanRows) {
    const [loans, reservations, equipment, rawApproved, profiles] = await oldOverviewReads(range)
    assert.equal(loans.length, expectedLoanRows)
    const from = new Date(range.from)
    const to = new Date(range.to)
    const now = new Date(p_now)
    const overdue = rawApproved.filter(loan => {
        const due = getDueDate(loan.end_date, loan.return_time)
        const created = new Date(loan.created_at)
        return due < now && ((due >= from && due <= to) || (created >= from && created <= to))
    })
    const special = await fetchReportRows(localUrl.origin,
        `special_loan_requests?select=id,borrower_name,equipment_type_name,quantity,purpose,status,created_at&${filter(range)}&order=created_at.desc`, headers)
    const latest = special.find(loan => loan.status === 'active')
    const latestActive = latest ? {
        id: latest.id, borrower_name: latest.borrower_name, equipment_type_name: latest.equipment_type_name,
        quantity: latest.quantity, purpose: latest.purpose
    } : null
    const actual = await newOverview(range)
    assert.deepEqual(actual, {
        loan_stats: calculateLoanStats(loans, overdue),
        reservation_stats: calculateReservationStats(reservations),
        equipment_stats: calculateEquipmentStats(equipment),
        today_loans: loans.filter(loan => new Date(loan.created_at) >= todayStart && new Date(loan.created_at) < todayEnd).length,
        popular_equipment: calculatePopularEquipment(loans, reservations, equipment).slice(0, 5),
        department_stats: calculateUserStats(profiles, loans, reservations, overdue).departmentStats.slice(0, 5),
        special_loan_summary: {
            total: special.length,
            active: special.filter(loan => loan.status === 'active').length,
            returned: special.filter(loan => loan.status === 'returned').length,
            cancelled: special.filter(loan => loan.status === 'cancelled').length,
            totalEquipment: special.reduce((total, loan) => total + loan.quantity, 0),
            latestActive
        }
    })
    await assert.rejects(newOverview(range, {}), /Overview RPC failed \((401|403)\)/)
}

async function measure(load, range) {
    sample = { requests: 0, responseBytes: 0 }
    const start = performance.now()
    await load(range)
    const result = { ...sample, elapsedMs: performance.now() - start }
    sample = null
    return result
}

function describe(results) {
    const times = results.map(row => row.elapsedMs).sort((a, b) => a - b)
    const { requests, responseBytes } = results[0]
    assert(results.every(row => row.requests === requests && row.responseBytes === responseBytes))
    return {
        requests,
        responseBytes,
        medianMs: +times[Math.ceil(times.length * 0.5) - 1].toFixed(2),
        p95Ms: +times[Math.ceil(times.length * 0.95) - 1].toFixed(2)
    }
}

globalThis.fetch = measuredFetch
try {
    const output = { samplesPerPath: samples, ranges: {} }
    for (const [name, from, to, rows] of [
        ['empty', '2000-01-01T00:00:00.000Z', '2000-01-02T00:00:00.000Z', 0],
        ['narrow', '2026-11-30T17:00:00.000Z', '2026-12-01T16:59:59.999Z', 1205],
        ['wide', '2026-10-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', 50_000]
    ]) {
        const range = { from, to }
        await assertParity(range, rows)
        const before = []
        const after = []
        for (let i = 0; i < samples; i += 1) {
            before.push(await measure(oldOverviewReads, range))
            after.push(await measure(newOverview, range))
        }
        const baseline = describe(before)
        const overview = describe(after)
        assert.equal(overview.requests, 1)
        assert(overview.requests <= baseline.requests / 2 && overview.responseBytes < baseline.responseBytes)
        output.ranges[name] = { rows, baseline, overview }
    }
    console.log(JSON.stringify(output, null, 2))
} finally {
    globalThis.fetch = nativeFetch
}

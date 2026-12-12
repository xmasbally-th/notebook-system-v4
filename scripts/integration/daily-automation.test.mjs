import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'

const nodeRequire = createRequire(import.meta.url)
const now = '2026-11-30T01:30:00.000Z'
class FixtureDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
}

function load(path, imports, env = {}) {
    const source = readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    } })
    const exports = {}
    const fixtureRequire = name => {
        if (Object.hasOwn(imports, name)) return imports[name]
        if (name === '@/lib/cron/authorize') return load('lib/cron/authorize.ts', imports, env)
        if (name === '@/lib/cron/outbox') return load('lib/cron/outbox.ts', imports, env)
        if (name === './refresh') return load('lib/loans/refresh.ts', imports, env)
        if (name === '@/lib/qr-scan-resolver') return load('lib/qr-scan-resolver.ts', imports, env)
        if (name === '@/lib/app-url') return load('lib/app-url.ts', imports, env)
        if (name === '@/lib/loans/return') return load('lib/loans/return.ts', imports, env)
        if (name === '@/lib/schemas/loanSchema') return load('lib/schemas/loanSchema.ts', imports, env)
        if (name === './commonSchema') return load('lib/schemas/commonSchema.ts', imports, env)
        if (name === '@/lib/domain/loan-deadline') return load('lib/domain/loan-deadline.ts', imports, env)
        if (name === '@/lib/loan-reminders') return load('lib/loan-reminders.ts', imports, env)
        return nodeRequire(name)
    }
    const quietConsole = { log() {}, warn() {}, error() {} }
    new Function('exports', 'require', 'process', 'Date', 'console', outputText)(
        exports, fixtureRequire, { env }, FixtureDate, quietConsole,
    )
    return exports
}

const cronSecret = 'synthetic-daily-credential'
const outboxSecret = 'synthetic-outbox-credential'
const request = (method, secret) => new Request('https://fixture.invalid/api/cron/daily-tasks', {
    method, headers: secret ? { authorization: 'Bearer ' + secret } : {},
})

test('daily route requires a configured matching bearer for GET and POST', async () => {
    let runs = 0
    const imports = {
        'next/server': { NextResponse: { json: Response.json } },
        '@/lib/cron/dailyAutomation': { runDailyAutomation: async () => { runs++; return { success: true } } },
    }
    const unconfigured = load('app/api/cron/daily-tasks/route.ts', imports)
    const configured = load('app/api/cron/daily-tasks/route.ts', imports, { CRON_SECRET: cronSecret })
    for (const method of ['GET', 'POST']) {
        assert.equal((await unconfigured[method](request(method))).status, 503)
        assert.equal((await configured[method](request(method))).status, 401)
        assert.equal((await configured[method](request(method, outboxSecret))).status, 401)
        assert.equal((await configured[method](request(method, cronSecret))).status, 200)
    }
    assert.equal(runs, 2)
})

test('daily route reports partial automation failure as unsuccessful', async () => {
    const route = load('app/api/cron/daily-tasks/route.ts', {
        'next/server': { NextResponse: { json: Response.json } },
        '@/lib/cron/dailyAutomation': { runDailyAutomation: async () => ({ success: false }) },
    }, { CRON_SECRET: cronSecret })
    const result = await route.POST(request('POST', cronSecret))
    assert.equal(result.status, 500)
    assert.deepEqual(await result.json(), { success: false })
})

test('Worker schedules the daily job separately from notification outbox dispatch', async () => {
    const calls = []
    const worker = load('custom-worker.ts', { './.open-next/worker.js': {
        default: {
            fetch: async request => {
                const path = new URL(request.url).pathname
                calls.push([path, request.method, request.headers.get('authorization')])
                return Response.json(path === '/api/cron/daily-tasks' ? { success: true } : { unsettled: 0 })
            },
        },
    } }).default
    const env = { CRON_SECRET: cronSecret, NOTIFICATION_OUTBOX_SECRET: outboxSecret }
    await worker.scheduled({ cron: '* * * * *' }, env, {})
    await worker.scheduled({ cron: '30 1 * * *' }, env, {})
    assert.deepEqual(calls, [
        ['/api/internal/notification-outbox', 'POST', 'Bearer ' + outboxSecret],
        ['/api/cron/daily-tasks', 'POST', 'Bearer ' + cronSecret],
    ])
    await assert.rejects(worker.scheduled({ cron: '30 1 * * *' }, { NOTIFICATION_OUTBOX_SECRET: outboxSecret }, {}))
    assert.equal(calls.length, 2)
})

test('a manual daily job requires approved administrator authorization', async () => {
    let runs = 0
    const adminAction = load('app/admin/settings/actions.ts', {
        '@/lib/auth-guard': { requireAdmin: async () => ({ error: 'Approval required' }) },
        '@/lib/supabase/server': { createClient: async () => ({
            auth: { getSession: async () => ({ data: { session: { user: { id: 'synthetic-admin' } } } }) },
            from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { role: 'admin' } }) }) }) }),
        }) },
        '@/lib/notifications': {},
        'next/cache': { revalidatePath: () => {} },
        '@/lib/cron/dailyAutomation': { runDailyAutomation: async () => { runs++; return { success: true } } },
    })
    assert.equal((await adminAction.triggerDailyAutomationAction()).success, false)
    assert.equal(runs, 0)
})

test('expiry reads profiles separately and only notifies for the unchanged reservation it expired', async () => {
    const reservations = [
        { id: 'eligible', user_id: 'owner-a', status: 'ready', updated_at: '2026-11-29T10:00:00Z' },
        { id: 'already-collected', user_id: 'owner-b', status: 'ready', updated_at: '2026-11-29T10:00:00Z' },
        { id: 'rescheduled', user_id: 'owner-b', status: 'approved', updated_at: null },
    ].map(row => ({ ...row, start_date: '2026-11-29T02:00:00Z', end_date: '2026-11-29T10:00:00Z', return_time: null }))
    const currentRows = new Map(reservations.map(row => [row.id, { ...row }]))
    currentRows.get('already-collected').status = 'completed'
    currentRows.get('rescheduled').updated_at = '2026-11-29T23:59:00Z'
    const notifications = []
    const pushed = []
    const db = {
        from(table) {
            let update
            const filters = {}
            const query = {
                select(columns) {
                    if (table === 'reservations' && !update) assert.doesNotMatch(columns, /\bprofiles\s*\(/)
                    return this
                },
                in() { return this },
                order() { return this },
                limit() { return this },
                gt() { filters.after = true; return this },
                eq(field, value) { filters[field] = value; return this },
                is(field, value) { filters[field] = value; return this },
                update(data) { update = data; return this },
                insert(row) { notifications.push(row.related_entity_id); return this },
                maybeSingle() { return this },
                then(resolve, reject) {
                    return Promise.resolve().then(() => {
                        if (table === 'reservations' && update) {
                            const row = currentRows.get(filters.id)
                            if (!row || !Object.entries(filters).every(([field, value]) => row[field] === value)) {
                                return { data: null, error: null }
                            }
                            Object.assign(row, update)
                            return { data: { id: row.id }, error: null }
                        }
                        if (table === 'reservations') return { data: filters.after ? [] : reservations, error: null }
                        if (table === 'profiles') return { data: [
                            { id: 'owner-a', user_id: 'recipient-a' },
                            { id: 'owner-b', user_id: 'recipient-b' },
                        ], error: null }
                        return { data: [], error: null }
                    }).then(resolve, reject)
                },
            }
            return query
        },
    }
    const automation = load('lib/cron/dailyAutomation.ts', {
        '@/lib/supabase/server': { createAdminClient: () => db },
        '@/lib/notifications': {
            sendDiscordNotification: async () => {},
            sendWeLPRUNotification: async ({ userIds }) => { pushed.push(...userIds); return { success: true } },
        },
        '@/lib/formatThaiDate': { formatThaiDate: () => 'synthetic date' },
    })
    const result = await automation.runDailyAutomation()
    assert.equal(result.success, true)
    assert.equal(result.expiredReservations.actionTaken, 1)
    assert.equal(currentRows.get('eligible').status, 'expired')
    assert.equal(currentRows.get('already-collected').status, 'completed')
    assert.equal(currentRows.get('rescheduled').status, 'approved')
    assert.deepEqual(notifications, ['eligible'])
    assert.deepEqual(pushed, ['recipient-a'])
})

test('staff return tells a retry the stored condition and that the return was already recorded', async () => {
    const staffActions = load('app/staff/returns/actions.ts', {
        '@/lib/auth-guard': { requireStaff: async () => ({ user: { id: 'fixture-staff' }, profile: { role: 'staff' } }) },
        '@/lib/staff-return-lookup': {},
        '@/lib/cron/outbox': { scheduleOutboxDelivery: () => assert.fail('Retry queued a second delivery') },
        'next/cache': { revalidatePath: () => {} },
        '@/lib/supabase/server': { createAdminClient: () => ({ rpc: (_, args) => ({ single: () => ({
            overrideTypes: async () => {
                assert.equal(args.p_condition, 'good')
                return { data: { applied: false, return_condition: 'damaged' }, error: null }
            },
        }) }) }) },
    })

    assert.deepEqual(await staffActions.returnLoan({
        loanId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
        equipmentId: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
        condition: 'good',
    }), { success: true, applied: false, condition: 'damaged' })
})

test('loan deadlines use the Bangkok date, the stored clock time and 17:00 for legacy loans', () => {
    const { computeBangkokDeadline, getBangkokDateStr, getLoanDaysOverdue } = load('lib/domain/loan-deadline.ts', {})
    const loan = { end_date: '2026-11-29T18:00:00Z', return_time: '08:30:45.123' }
    assert.equal(getBangkokDateStr(loan.end_date), '2026-11-30')
    assert.equal(computeBangkokDeadline(loan.end_date, loan.return_time).toISOString(), '2026-11-30T01:30:45.123Z')
    assert.equal(computeBangkokDeadline(loan.end_date, null).toISOString(), '2026-11-30T10:00:00.000Z')
    assert.equal(computeBangkokDeadline('2026-11-30').toISOString(), '2026-11-30T10:00:00.000Z')
    assert.equal(getLoanDaysOverdue(loan, new Date('2026-11-30T01:30:45.123Z')), 0)
    assert.equal(getLoanDaysOverdue(loan, new Date('2026-11-30T01:30:45.124Z')), 1)
    assert.equal(getLoanDaysOverdue(loan, new Date('2026-12-02T01:30:45.123Z')), 2)
    assert.equal(getLoanDaysOverdue({ end_date: 'invalid' }), 0)
})

const loanFixture = (number, fields = {}) => ({
    id: `aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaa${number}`,
    user_id: 'fixture-borrower', status: 'approved', last_reminder_at: null,
    end_date: '2026-11-29T10:00:00Z', return_time: '17:00:00',
    profiles: { id: 'fixture-borrower', user_id: 'fixture-recipient' }, equipment: { name: 'Test asset' },
    ...fields,
})

function reminderFixture(loans, overrides = {}, insertErrors = []) {
    const current = new Map(loans.map(loan => [loan.id, { ...loan, ...overrides[loan.id] }]))
    const notifications = []
    const db = {
        from(table) {
            let update
            let notification
            let single = false
            const filters = {}
            return {
                select() { return this },
                eq(field, value) { filters[field] = value; return this },
                is(field, value) { filters[field] = value; return this },
                in() { return this },
                order() { return this },
                limit() { return this },
                gt() { filters.after = true; return this },
                update(data) { update = data; return this },
                insert(row) { notification = row; return this },
                single() { single = true; return this },
                maybeSingle() { single = true; return this },
                then(resolve, reject) {
                    return Promise.resolve().then(() => {
                        if (table === 'notifications') {
                            const error = insertErrors.shift()
                            if (error) return { data: null, error }
                            notifications.push([notification.related_entity_id, notification.type, notification.message])
                        }
                        if (table !== 'loanRequests') return { data: [], error: null }
                        if (!update) {
                            const rows = filters.after ? [] : loans.filter(row => Object.entries(filters).every(([field, value]) => row[field] === value))
                            return { data: single ? rows[0] ?? null : rows, error: null }
                        }
                        const row = current.get(filters.id)
                        if (!row || !Object.entries(filters).every(([field, value]) => row[field] === value)) {
                            return { data: null, error: null }
                        }
                        Object.assign(row, update)
                        return { data: { id: row.id }, error: null }
                    }).then(resolve, reject)
                },
            }
        },
    }
    return { db, notifications, current }
}

test('daily reminders claim an unchanged approved loan before dispatching; both kinds exclude stale rows', async () => {
    const overdue = loanFixture(1)
    const returnedAfterRead = loanFixture(2)
    const dueToday = loanFixture(3, { end_date: '2026-11-29T18:00:00Z', return_time: null })
    const rescheduledAfterRead = loanFixture(4, { end_date: dueToday.end_date })
    const remindedAfterRead = loanFixture(5, { end_date: dueToday.end_date })
    const deadlineNow = loanFixture(6, { end_date: dueToday.end_date, return_time: '08:30:00' })
    const fixture = reminderFixture([overdue, returnedAfterRead, dueToday, rescheduledAfterRead, remindedAfterRead, deadlineNow], {
        [returnedAfterRead.id]: { status: 'returned' },
        [rescheduledAfterRead.id]: { return_time: '18:00:00' },
        [remindedAfterRead.id]: { last_reminder_at: now },
    })
    const out = []
    const automation = load('lib/cron/dailyAutomation.ts', {
        '@/lib/supabase/server': { createAdminClient: () => fixture.db },
        '@/lib/notifications': {
            sendDiscordNotification: async () => {},
            sendWeLPRUNotification: async payload => { out.push(payload); return { success: true } },
        },
        '@/lib/formatThaiDate': { formatThaiDate: () => 'fixture' },
    })
    const result = await automation.runDailyAutomation()
    assert.equal(result.success, true)
    assert.equal(result.overdue.actionTaken, 1)
    assert.equal(result.dueSoon.actionTaken, 1)
    assert.deepEqual(fixture.notifications.map(([id, type]) => [id, type]), [
        [overdue.id, 'loan_overdue'], [dueToday.id, 'loan_due_soon'],
    ])
    assert.match(fixture.notifications[1][2], /17:00/)
    assert.equal(out.length, 2)
    assert.equal(fixture.current.get(returnedAfterRead.id).last_reminder_at, null)
})

test('a manual reminder requires an approved operator and an unchanged overdue loan', async () => {
    const overdue = loanFixture(1)
    const returnedBeforeRead = loanFixture(2, { status: 'returned' })
    const returnedAfterRead = loanFixture(3)
    const dueToday = loanFixture(4, { end_date: '2026-11-29T18:00:00Z', return_time: null })
    const fixture = reminderFixture([overdue, returnedBeforeRead, returnedAfterRead, dueToday], {
        [returnedAfterRead.id]: { status: 'returned' },
    })
    let authorized = false
    const posted = []
    const actions = load('app/notifications/actions.ts', {
        '@/lib/auth-guard': { requireStaff: async () => authorized ? {} : { error: 'Approval required' } },
        '@/lib/supabase/server': { createClient: async () => fixture.db },
        '@/lib/notifications': {},
        '@/lib/formatThaiDate': { formatThaiDate: () => 'fixture' },
        '@/lib/schemas': {},
        '@/lib/serverNotify': { notifyAndLog: async payload => { posted.push(payload) } },
    })
    assert.equal((await actions.notifyOverdueLoan(overdue.id)).success, false)
    authorized = true
    for (const loan of [returnedBeforeRead, returnedAfterRead, dueToday]) {
        assert.equal((await actions.notifyOverdueLoan(loan.id)).success, false)
    }
    assert.equal((await actions.notifyOverdueLoan(overdue.id)).success, true)
    assert.equal(posted.length, 1)
    assert.equal(fixture.notifications.length, 1)
    assert.match(fixture.notifications[0][2], /1 วัน/)
    assert.equal(fixture.current.get(overdue.id).last_reminder_at, now)
})

test('confirmed notification insert rejection restores the previous reminder stamp for retry', async () => {
    const lastReminder = '2026-11-28T01:30:00.412385+00:00'
    const loan = loanFixture(1, { last_reminder_at: lastReminder })
    const fixture = reminderFixture([loan], {}, [{ code: '40001', message: 'Synthetic serialization failure' }])
    const automation = load('lib/cron/dailyAutomation.ts', {
        '@/lib/supabase/server': { createAdminClient: () => fixture.db },
        '@/lib/notifications': { sendDiscordNotification: async () => {}, sendWeLPRUNotification: async () => {} },
        '@/lib/formatThaiDate': { formatThaiDate: () => 'fixture' },
    })
    const failure = await automation.runDailyAutomation()
    assert.equal(failure.success, false)
    assert.equal(failure.overdue.actionTaken, 0)
    assert.equal(fixture.current.get(loan.id).last_reminder_at, lastReminder)
    const retry = await automation.runDailyAutomation()
    assert.equal(retry.overdue.actionTaken, 1)
    assert.equal(fixture.current.get(loan.id).last_reminder_at, now)
    assert.equal(fixture.notifications.length, 1)
})

test('Vercel GET and internal POST use separate credentials and do not dispatch HEAD', async () => {
    let calls = 0
    const imports = {
        'next/server': {},
        '@/lib/notificationOutbox': { drainNotificationOutbox: async () => ({ unsettled: 0, claimed: ++calls }) },
    }
    const env = { CRON_SECRET: cronSecret, NOTIFICATION_OUTBOX_SECRET: outboxSecret }
    for (const [path, method, expected, wrong] of [
        ['cron', 'GET', cronSecret, outboxSecret],
        ['internal', 'POST', outboxSecret, cronSecret],
    ]) {
        const file = 'app/api/' + path + '/notification-outbox/route.ts'
        const route = load(file, imports, env)
        assert.equal((await load(file, imports)[method](request(method, expected))).status, 503)
        assert.equal((await route[method](request(method, wrong))).status, 401)
        assert.equal((await route[method](request(method, expected))).status, 200)
        if (method === 'GET') assert.equal(route.HEAD().status, 405)
    }
    assert.equal(calls, 2)
})

test('delivery runs after the Vercel response and scheduler failures leave the transaction successful', async () => {
    let work
    let calls = 0
    const imports = {
        'next/server': { after: fn => { work = fn } },
        '@/lib/notificationOutbox': { drainNotificationOutbox: async () => { calls++; throw Error('offline') } },
    }
    const file = 'lib/cron/outbox.ts'
    load(file, imports).scheduleOutboxDelivery()
    assert.equal(work, undefined)
    const queue = load(file, imports, { VERCEL: '1' })
    queue.scheduleOutboxDelivery()
    assert.equal(calls, 0)
    await work()
    assert.equal(calls, 1)
    imports['next/server'].after = () => { throw Error('unavailable') }
    assert.doesNotThrow(() => queue.scheduleOutboxDelivery())
})

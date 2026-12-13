import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { createJiti } from 'jiti'
import ts from 'typescript'

const schemas = await createJiti(import.meta.url).import('../../lib/schemas/loanSchema.ts')
const pendingId = '10000000-0000-4000-8000-000000000001'
const staleId = '10000000-0000-4000-8000-000000000002'
const actorId = '10000000-0000-4000-8000-000000000003'
const borrowerId = '10000000-0000-4000-8000-000000000004'
const reason = 'อุปกรณ์อยู่ระหว่างตรวจสภาพ'

function compileModule(path) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } })
    const evaluate = compileFunction(outputText, ['exports', 'require'], { filename: path })

    return imports => {
        const exports = {}
        evaluate(exports, key => {
            assert(key in imports, `Unexpected import ${key}`)
            return imports[key]
        })
        return exports
    }
}

const loadGuard = compileModule('../../lib/auth-guard.ts')
const loadStaff = compileModule('../../app/staff/loans/actions.ts')
const loadAdmin = compileModule('../../app/admin/loans/actions.ts')
const loadDecisions = compileModule('../../lib/loans/decisions.ts')
const loadNotify = compileModule('../../lib/loans/notify-decision.ts')

function createFixture(role, status = 'approved') {
    const profileReads = []
    const notifications = []
    const calls = []
    const client = {
        auth: { getUser: async () => ({ data: { user: { id: actorId } }, error: null }) },
        from(table) {
            assert.equal(table, 'profiles')
            return {
                select() { return this },
                eq(column, value) { profileReads.push(value); return this },
                async single() { return { data: { id: actorId, role, status }, error: null } },
            }
        },
        rpc(name, args) {
            assert.equal(name, 'decide_pending_loans')
            calls.push(args)
            const data = args.p_loan_ids.includes(pendingId)
                ? [{ loan_id: pendingId, borrower_notification_id: borrowerId, equipment_name: 'Notebook' }]
                : []
            return { overrideTypes: async () => ({ data, error: null }) }
        },
    }
    const server = { createClient: async () => client }
    const imports = {
        'next/server': { after: task => task() },
        '@/lib/supabase/server': server,
        '@/lib/auth-guard': loadGuard({ '@/lib/supabase/server': server }),
        '@/lib/schemas/loanSchema': schemas,
        '@/lib/loans/return': {},
        './notify-decision': loadNotify({
            '@/lib/app-url': { getAppUrl: () => 'https://fixture.invalid' },
            '@/lib/domain/loan-deadline': { formatBangkokDate: () => 'date' },
            '@/lib/serverNotify': { notifyAndLog: async payload => notifications.push(payload) },
        }),
        './refresh': { refreshLoans() {} },
    }
    imports['@/lib/loans/decisions'] = loadDecisions(imports)
    return { actions: loadStaff(imports), admin: loadAdmin(imports), calls, notifications, profileReads }
}

test('a staff rejection trims the reason and leaves audit attribution to the authenticated RPC', async () => {
    const { actions, calls, notifications, profileReads } = createFixture('staff')
    assert.deepEqual(await actions.rejectLoan(pendingId, '  ' + reason + ' '), { success: true })
    assert.deepEqual(calls, [{ p_source: 'staff', p_loan_ids: [pendingId], p_decision: 'rejected', p_reason: reason }])
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].activity, undefined)
    assert.deepEqual(notifications[0].welpruUserIds, [borrowerId])
    assert.equal(notifications[0].welpruVariables.reason, reason)
    assert.deepEqual(profileReads, [actorId])
})

test('staff batch checks the operator once, reports a stale loan and notifies only changed rows', async () => {
    const { actions, notifications, profileReads } = createFixture('admin')
    assert.deepEqual(await actions.bulkRejectLoans([pendingId, staleId], reason), {
        success: false,
        successCount: 1,
        failedCount: 1,
        results: [
            { id: pendingId, success: true, error: undefined },
            { id: staleId, success: false, error: 'คำขอนี้ถูกดำเนินการแล้ว กรุณาโหลดข้อมูลใหม่' },
        ],
    })
    assert.equal(notifications.length, 1)
    assert.match(notifications[0].discordMessage, /Admin/)
    assert.deepEqual(profileReads, [actorId])
})

test('both approval pages use the audited RPC and skip stale notifications', async () => {
    const { actions, admin, calls, notifications } = createFixture('admin')
    assert.deepEqual(await actions.approveLoan(pendingId), { success: true })
    assert.deepEqual(await admin.approveLoanRequests([pendingId, staleId]), {
        success: true, count: 1, updatedIds: [pendingId],
    })
    assert.ok((await admin.approveLoanRequests([staleId])).error)
    assert.deepEqual(calls.map(call => call.p_source), ['staff', 'admin', 'admin'])
    assert.ok(calls.every(call => call.p_decision === 'approved' && call.p_reason === null))
    assert.equal(notifications.length, 2)
    assert.ok(notifications.every(note => note.eventKey === 'loan_approved' && !note.activity))
})

test('admin forwards optional reason without changing bulk rejection without a reason', async () => {
    const { admin, calls, notifications } = createFixture('admin')
    await admin.rejectLoanRequests([pendingId], reason)
    await admin.rejectLoanRequests([pendingId, staleId])
    assert.deepEqual(calls.map(call => call.p_reason), [reason, null])
    assert.equal(notifications[0].welpruVariables.reason, reason)
})

test('invalid input and unapproved or unauthorized accounts never reach the RPC', async () => {
    const { actions, admin, calls } = createFixture('staff')
    assert.equal((await actions.rejectLoan(pendingId, '  ')).success, false)
    assert.ok((await admin.rejectLoanRequests([pendingId], 'x'.repeat(501))).error)
    assert.ok((await admin.approveLoanRequests([])).error)
    assert.equal(calls.length, 0)
    for (const fixture of [createFixture('user'), createFixture('admin', 'rejected')]) {
        assert.equal((await fixture.actions.approveLoan(pendingId)).success, false)
        assert.ok((await fixture.admin.rejectLoanRequests([pendingId])).error)
        assert.equal(fixture.calls.length, 0)
    }
})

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
const loadActions = compileModule('../../app/staff/loans/actions.ts')

function createFixture(role) {
    const profileReads = []
    const notifications = []
    const loans = new Map([
        [pendingId, { id: pendingId, status: 'pending', user_id: borrowerId }],
        [staleId, { id: staleId, status: 'approved', user_id: borrowerId }],
    ])
    const client = {
        auth: { getUser: async () => ({ data: { user: { id: actorId } }, error: null }) },
        from(table) {
            const filters = {}
            let changes
            return {
                eq(column, value) {
                    filters[column] = value
                    return this
                },
                select() { return this },
                update(values) {
                    changes = values
                    return this
                },
                async single() {
                    assert.equal(table, 'profiles')
                    profileReads.push(filters.id)
                    return { data: { id: actorId, role, status: 'approved' }, error: null }
                },
                async maybeSingle() {
                    assert.equal(table, 'loanRequests')
                    const row = loans.get(filters.id)
                    if (!row || row.status !== filters.status) return { data: null, error: null }
                    Object.assign(row, changes)
                    return { data: row, error: null }
                },
            }
        },
    }
    const server = { createClient: async () => client }
    const actions = loadActions({
        '@/lib/supabase/server': server,
        '@/lib/auth-guard': loadGuard({ '@/lib/supabase/server': server }),
        '@/lib/schemas': schemas,
        '@/lib/domain': {},
        '@/lib/serverNotify': { notifyAndLog: async payload => notifications.push(payload) },
        'next/cache': { revalidatePath() {} },
    })

    return { actions, loans, notifications, profileReads }
}

test('a staff rejection uses one actor profile read and records the guarded role used for its audit', async () => {
    const { actions, loans, notifications, profileReads } = createFixture('staff')

    assert.deepEqual(await actions.rejectLoan(pendingId, reason), { success: true })
    assert.equal(loans.get(pendingId).status, 'rejected')
    assert.equal(loans.get(pendingId).rejection_reason, reason)
    assert.equal(notifications.length, 1)
    const audit = notifications[0].activity
    assert.equal(audit.staffId, actorId)
    assert.equal(audit.staffRole, 'staff')
    assert.equal(audit.actionType, 'reject_loan')
    assert.equal(audit.targetId, pendingId)
    assert.equal(audit.targetUserId, borrowerId)
    assert.equal(audit.details.reason, reason)
    assert.deepEqual(profileReads, [actorId])
})

test('bulk rejection preserves admin audit role and reports a stale loan without side effects', async () => {
    const { actions, loans, notifications, profileReads } = createFixture('admin')

    assert.deepEqual(await actions.bulkRejectLoans([pendingId, staleId], reason), {
        success: false,
        successCount: 1,
        failedCount: 1,
        results: [
            { id: pendingId, success: true, error: undefined },
            { id: staleId, success: false, error: 'คำขอนี้ถูกดำเนินการแล้ว กรุณาโหลดข้อมูลใหม่' },
        ],
    })
    assert.equal(loans.get(pendingId).status, 'rejected')
    assert.deepEqual(loans.get(staleId), { id: staleId, status: 'approved', user_id: borrowerId })
    assert.deepEqual(notifications.map(({ activity }) => [activity.targetId, activity.staffRole]), [[pendingId, 'admin']])
    assert.deepEqual(profileReads, [actorId, actorId])
})

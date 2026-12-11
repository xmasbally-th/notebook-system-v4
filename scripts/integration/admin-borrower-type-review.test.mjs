import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
import * as jsxRuntime from 'react/jsx-runtime'
import * as React from 'react'
import ts from 'typescript'

const load = createJiti(import.meta.url, { alias: { '@': fileURLToPath(new URL('../../', import.meta.url)) } })
const schemas = await load.import('../../lib/schemas/profileSchema.ts')
const common = await load.import('../../lib/schemas/commonSchema.ts')
const actorId = '40000000-0000-4000-8000-000000000001'
const applicantId = '40000000-0000-4000-8000-000000000002'
const requestId = '40000000-0000-4000-8000-000000000003'
const secondApplicantId = '40000000-0000-4000-8000-000000000004'
const secondRequestId = '40000000-0000-4000-8000-000000000005'
const applicant = { userId: applicantId, expectedStatus: 'pending', requestId, isTypeApproved: false }

function compileModule(path) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    })
    const evaluate = compileFunction(outputText, ['exports', 'require'], { filename: path })
    return imports => {
        const exports = {}
        evaluate(exports, key => {
            assert(key in imports, 'Unexpected import ' + key)
            return imports[key]
        })
        return exports
    }
}

const loadGuard = compileModule('../../lib/auth-guard.ts')
const loadActions = compileModule('../../app/admin/users/actions.ts')
const loadUsersPage = compileModule('../../app/admin/users/page.tsx')

function fixture({ role = 'admin', staleRequestId, effectiveUserType = null } = {}) {
    const reviews = []
    const emails = []
    const paths = []
    const account = { status: 'pending', user_type: effectiveUserType }
    const client = {
        auth: { getUser: async () => ({ data: { user: { id: actorId } }, error: null }) },
        from: table => {
            assert.equal(table, 'profiles')
            return {
                select() { return this },
                eq() { return this },
                async single() { return { data: { id: actorId, role, status: 'approved' }, error: null } },
            }
        },
    }
    const servers = {
        createClient: async () => client,
        createAdminClient: () => ({
            from(table) {
                assert.equal(table, 'profiles')
                const filters = {}
                let changes
                let requireVerified = false
                return {
                    update(values) { changes = values; return this },
                    eq(field, value) { filters[field] = value; return this },
                    not(field, operator, value) {
                        assert.deepEqual([field, operator, value], ['user_type', 'is', null])
                        requireVerified = true
                        return this
                    },
                    select() { return this },
                    async maybeSingle() {
                        if (filters.id !== applicantId || filters.status !== account.status ||
                            (requireVerified && !account.user_type)) {
                            return { data: null, error: null }
                        }
                        Object.assign(account, changes)
                        return { data: { email: applicantId + '@example.invalid', first_name: 'Fixture' }, error: null }
                    },
                }
            },
            rpc(name, args) {
                assert.equal(name, 'review_borrower_type_request')
                reviews.push(args)
                return {
                    async single() {
                        if (args.p_request_id === staleRequestId) {
                            return { error: { code: 'PT409', message: 'คำขอเปลี่ยนแล้ว กรุณาโหลดข้อมูลใหม่' } }
                        }
                        return {
                            data: {
                                id: args.p_profile_id,
                                email: args.p_profile_id + '@example.invalid',
                                first_name: 'Fixture',
                                last_name: 'Applicant',
                                user_type: 'lecturer',
                            },
                            error: null,
                        }
                    }
                }
            },
        }),
    }
    const actions = loadActions({
        '@/lib/supabase/server': servers,
        '@/lib/auth-guard': loadGuard({ '@/lib/supabase/server': servers }),
        '@/lib/schemas': { ...schemas, ...common },
        '@/lib/schemas/profileSchema': schemas,
        '@/lib/email': { sendApprovalEmail: async email => emails.push(email) },
        '@/lib/notifications': {
            sendDiscordNotification: async () => {},
            sendWeLPRUNotification: async () => {},
        },
        'next/cache': { revalidatePath: path => paths.push(path) },
    })
    return { actions, reviews, emails, paths, account }
}

test('admin account approval applies the initial borrower type from the reviewed request', async () => {
    const { actions, reviews, emails, paths } = fixture()
    assert.equal((await actions.updateUserStatus(applicant, 'approved')).success, true)
    assert.deepEqual(reviews.map(r => [r.p_profile_id, r.p_request_id, r.p_actor_id, r.p_approve, r.p_approve_account]), [
        [applicantId, requestId, actorId, true, true],
    ])
    assert.equal(reviews[0].p_expected_status, applicant.expectedStatus)
    assert.deepEqual(emails, [applicantId + '@example.invalid'])
    assert(paths.includes('/admin/users'))
})

test('staff account approval cannot approve an initial borrower type', async () => {
    const { actions, reviews, emails } = fixture({ role: 'staff' })
    assert((await actions.updateUserStatus(applicant, 'approved')).error)
    assert.deepEqual(reviews, [])
    assert.deepEqual(emails, [])
})

test('an approved borrower request can be rejected by admin without a second account approval', async () => {
    const { actions, reviews, emails } = fixture()
    assert.equal((await actions.reviewBorrowerTypeRequest(applicantId, requestId, 'reject')).success, true)
    assert.deepEqual(reviews.map(r => [r.p_profile_id, r.p_request_id, r.p_approve, r.p_approve_account]), [
        [applicantId, requestId, false, false],
    ])
    assert.deepEqual(emails, [])
})

test('stale request returns a reload error and triggers no approval email', async () => {
    const { actions, emails } = fixture({ staleRequestId: requestId })
    assert.match((await actions.updateUserStatus(applicant, 'approved')).error ?? '', /โหลดข้อมูลใหม่/)
    assert.deepEqual(emails, [])
})

test('bulk approval applies each displayed request once and reports committed accounts', async () => {
    const { actions, reviews, emails } = fixture()
    const another = { ...applicant, userId: secondApplicantId, requestId: secondRequestId }
    assert.equal((await actions.updateMultipleUserStatus([applicant, another], 'approved')).count, 2)
    assert.deepEqual(reviews.map(r => r.p_request_id).sort(), [requestId, secondRequestId])
    assert.deepEqual(emails.sort(), [applicantId + '@example.invalid', secondApplicantId + '@example.invalid'])
})

test('a stale selection in bulk leaves the other approved account committed and reports the exact failed row', async () => {
    const { actions, emails } = fixture({ staleRequestId: requestId })
    const another = { ...applicant, userId: secondApplicantId, requestId: secondRequestId }
    const result = await actions.updateMultipleUserStatus([applicant, another], 'approved')
    assert.equal(result.success, false)
    assert.equal(result.count, 1)
    assert.deepEqual(result.failures.map(item => item.userId), [applicantId])
    assert.deepEqual(emails, [secondApplicantId + '@example.invalid'])
})

test('staff cannot accept or reject a borrower type directly', async () => {
    const { actions, reviews } = fixture({ role: 'staff' })
    assert((await actions.reviewBorrowerTypeRequest(applicantId, requestId, 'approve')).error)
    assert((await actions.reviewBorrowerTypeRequest(applicantId, requestId, 'reject')).error)
    assert.deepEqual(reviews, [])
})

test('staff can restore a previously verified account once and retain its approved type', async () => {
    const { actions, emails, reviews, account } = fixture({ role: 'staff', effectiveUserType: 'lecturer' })
    const snapshot = { ...applicant, isTypeApproved: true, requestId: null }
    assert.equal((await actions.updateUserStatus(snapshot, 'approved')).success, true)
    assert.match((await actions.updateUserStatus(snapshot, 'approved')).error ?? '', /โหลดข้อมูลใหม่/)
    assert.equal(account.status, 'approved')
    assert.equal(account.user_type, 'lecturer')
    assert.deepEqual(emails, [applicantId + '@example.invalid'])
    assert.deepEqual(reviews, [])
})

test('account approval checks that the displayed approved type still exists', async () => {
    const { actions, emails, reviews, account } = fixture({ role: 'staff' })
    const snapshot = { ...applicant, isTypeApproved: true, requestId: null }
    assert((await actions.updateUserStatus(snapshot, 'approved')).error)
    assert.equal(account.status, 'pending')
    assert.deepEqual(emails, [])
    assert.deepEqual(reviews, [])
})

test('the Admin type-review tab retrieves pending requests beyond the first thousand profiles', async () => {
    const fixtureUser = { id: applicantId, status: 'approved', pending_user_type: 'lecturer', user_type_request_id: requestId }
    const filters = []
    const orders = []
    let range
    let count
    function userTable() {}
    const supabase = {
        from(table) {
            return {
                select(_fields, options) { if (table === 'profiles') count = options.count; return this },
                eq() { return this },
                not(...args) { filters.push(args); return this },
                order(field) { if (table === 'profiles') orders.push(field); return this },
                range(from, to) { range = [from, to]; return this },
                then(resolve) {
                    return resolve(table === 'profiles' ? { data: [fixtureUser], count: 1050 } : { data: [] })
                },
            }
        },
    }
    const page = loadUsersPage({
        'react': React,
        'react/jsx-runtime': jsxRuntime,
        'next/link': { default: () => null },
        'next/navigation': { redirect: href => { throw Error('Unexpected redirect to ' + href) } },
        './user-table': { default: userTable },
        '@/lib/supabase/server': { createClient: async () => supabase },
        '@/components/admin/AdminPageHeader': { default: () => null },
        'lucide-react': {},
    })
    const layout = await page.default({ searchParams: Promise.resolve({ view: 'borrower-types', page: '41' }) })
    const body = layout.props.children.find(child => child.type === React.Suspense).props.children
    const content = await body.type(body.props)
    const userTableElement = content.props.children.find(child => child.type === userTable)
    assert.deepEqual(userTableElement.props.users, [fixtureUser])
    assert(userTableElement.props.typeReviewQueue)
    assert.equal(count, 'exact')
    assert.deepEqual(filters, [['user_type_request_id', 'is', null], ['pending_user_type', 'is', null]])
    assert.deepEqual(orders, ['user_type_requested_at', 'id'])
    assert.deepEqual(range, [1000, 1024])
})

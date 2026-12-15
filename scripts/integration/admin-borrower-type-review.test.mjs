import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
import * as jsxRuntime from 'react/jsx-runtime'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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
const loadReviewQueue = compileModule('../../app/admin/users/review-queue.tsx')
const review = await load.import('../../app/admin/users/review.ts')
const borrower = await load.import('../../lib/borrower-type.ts')

function fixture({ role = 'admin', staleRequestId, effectiveUserType = null, failedRequestId, status = 'approved' } = {}) {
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
                async single() { return { data: { id: actorId, role, status }, error: null } },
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
                        if (args.p_request_id === failedRequestId) throw new Error('connection interrupted')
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
        './review': review,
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

const first = { userId: applicantId, requestId }
const second = { userId: secondApplicantId, requestId: secondRequestId }

test('type-only approval verifies actor and approved status, binds request IDs and sends no account notices', async () => {
    const { actions, reviews, emails, paths } = fixture()
    const result = await actions.approveBorrowerTypeRequests([first, second])
    assert.deepEqual(result, { count: 2, failures: [] })
    assert.deepEqual(reviews, [first, second].map(item => ({
        p_actor_id: actorId, p_profile_id: item.userId, p_request_id: item.requestId, p_approve: true,
        p_expected_status: 'approved', p_approve_account: false, p_reject_reason: null,
    })))
    assert.deepEqual(emails, [])
    assert.equal(paths.filter(path => path === '/admin/users').length, 1)
})

test('the current type action also checks the account has stayed approved', async () => {
    const { actions, reviews } = fixture()
    assert.equal((await actions.reviewBorrowerTypeRequest(applicantId, requestId, 'approve')).success, true)
    assert.equal(reviews[0].p_expected_status, 'approved')
    assert.equal(reviews[0].p_approve_account, false)
})

test('staff, users and pending admins cannot approve a batch of types', async () => {
    for (const actor of [{ role: 'staff' }, { role: 'user' }, { status: 'pending' }]) {
        const { actions, reviews } = fixture(actor)
        assert((await actions.approveBorrowerTypeRequests([first])).error)
        assert.deepEqual(reviews, [])
    }
})

test('malformed, oversized, duplicate profile or duplicate request selections cannot write anything', async () => {
    const { actions, reviews } = fixture()
    const oversized = Array.from({ length: 26 }, (_, i) => ({
        userId: applicantId.slice(0, -2) + String(i).padStart(2, '0'),
        requestId: requestId.slice(0, -3) + '1' + String(i).padStart(2, '0'),
    }))
    for (const invalid of [null, [], [{ userId: applicantId }], [{ ...first, requestId: 'bad' }], oversized,
        [first, { ...second, userId: first.userId }], [first, { ...second, requestId: first.requestId }]]) {
        assert((await actions.approveBorrowerTypeRequests(invalid)).error)
    }
    assert.deepEqual(reviews, [])
})

test('changed and interrupted requests are reported independently without replaying successful ones', async () => {
    for (const params of [{ staleRequestId: requestId }, { failedRequestId: requestId }]) {
        const { actions, reviews } = fixture(params)
        const result = await actions.approveBorrowerTypeRequests([first, second])
        assert.equal(result.count, 1)
        assert.deepEqual(result.failures.map(row => row.userId), [applicantId])
        assert.deepEqual(reviews.map(row => row.p_request_id), [requestId, secondRequestId])
        assert(!result.failures[0].error.includes('connection interrupted'))
    }
})

async function reviewPage({ pageNumber = '41', type, authorized = true, failure } = {}) {
    const fixtureUser = { id: applicantId, status: 'approved', pending_user_type: 'lecturer', user_type_request_id: requestId }
    const filters = []
    const orders = []
    const equals = []
    const columns = []
    const history = []
    let range
    let count
    function reviewList() {}
    const supabase = {
        from(table) {
            assert.equal(table, 'profiles')
            let head
            return {
                select(fields, options) { columns.push(fields); count = options.count; head = options.head; return this },
                eq(...args) { equals.push(args); return this },
                in(...args) { history.push(args); return this },
                not(...args) { filters.push(args); return this },
                order(field, options) { if (options?.referencedTable) history.push([field, options]); else orders.push(field); return this },
                limit(...args) { history.push(args); return this },
                range(from, to) { range = [from, to]; return this },
                returns() { return this },
                then(resolve) {
                    const row = { ...fixtureUser, user_id: type === 'lecturer' ? 'private-id' : null }
                    return resolve(head ? { count: 2100 } : { data: [row], count: 1050, error: failure })
                },
            }
        },
    }
    const shared = {
        'react': React,
        'react/jsx-runtime': jsxRuntime,
        'next/link': { default: () => null },
        'next/navigation': { redirect: href => { throw Error('redirect ' + href) } },
        './review': review,
        '@/lib/borrower-type': borrower,
    }
    const queue = loadReviewQueue({
        ...shared,
        './review-list': { default: reviewList },
        '@/lib/auth-guard': { requireAdmin: async () => ({ supabase: authorized ? supabase : null }) },
    })
    const page = loadUsersPage({
        ...shared,
        './review-queue': queue,
        './user-table': {},
        '@/lib/supabase/server': {},
        '@/components/admin/AdminPageHeader': { default: () => null },
        'lucide-react': {},
    })
    const layout = await page.default({ searchParams: Promise.resolve({ view: 'borrower-types', page: pageNumber, type }) })
    const body = layout.props.children.find(child => child.type === React.Suspense).props.children
    const content = await body.type(body.props)
    const list = content.props.children.find(child => child.type === reviewList)
    assert.deepEqual(list.props.rows, [{ ...fixtureUser, missingUserId: type !== 'lecturer' }])
    return { filters, equals, orders, range, count, columns, history, content }
}

test('the Admin type-review tab retrieves pending requests beyond the first thousand profiles', async () => {
    const { count, filters, orders, range } = await reviewPage()
    assert.equal(count, 'exact')
    assert.deepEqual(filters, [['user_type_request_id', 'is', null], ['pending_user_type', 'is', null]])
    assert.deepEqual(orders, ['user_type_requested_at', 'id'])
    assert.deepEqual(range, [1000, 1024])
})

test('server filters before pagination and only embeds the last non-guest loan date', async () => {
    const { equals, history, columns, content } = await reviewPage({ type: 'lecturer' })
    assert.deepEqual(equals, [['history.is_external_borrower', false], ['pending_user_type', 'lecturer']])
    assert.deepEqual(history, [
        ['history.status', ['approved', 'returned']],
        ['start_date', { referencedTable: 'history', ascending: false, nullsFirst: false }],
        [1, { referencedTable: 'history' }],
    ])
    assert.match(columns[0], /history:loanRequests!fk_loanrequests_profiles\(start_date\)$/)
    assert(!columns[0].includes('phone_number'))
    assert.equal(columns[1], 'id')
    const links = content.props.children[2].props.children[1].props.children
    assert.deepEqual(links.map(link => link.props.href), [review.reviewHref(40, 'lecturer'), review.reviewHref(42, 'lecturer')])
})

test('invalid filters are ignored and out-of-range redirects retain the active type', async () => {
    const { range, equals } = await reviewPage({ pageNumber: '-1', type: 'invalid' })
    assert.deepEqual(range, [0, 24])
    assert.deepEqual(equals, [['history.is_external_borrower', false]])
    await assert.rejects(reviewPage({ type: 'staff', failure: { code: 'PGRST103' } }), /redirect \/admin\/users\?view=borrower-types&type=staff$/)
    await assert.rejects(reviewPage({ authorized: false }), /redirect \/$/)
})

test('preview shows each matching type and applicant and waits for explicit confirmation before writing', async () => {
    const { actions, reviews } = fixture({ staleRequestId: requestId })
    const rows = [first, second].map(({ userId, requestId: token }, i) => ({
        id: userId, user_type_request_id: token, email: `test${i}@example.invalid`,
        first_name: 'Applicant', last_name: String(i), status: 'approved',
        pending_user_type: i ? 'lecturer' : 'student', missingUserId: !i, history: [],
    }))
    const notices = []
    let failures
    let cancelled = false
    const dialog = compileModule('../../app/admin/users/review-dialog.tsx')({
        'react': { useState: value => [value, () => {}], useEffect() {}, useRef: () => ({}) },
        'react/jsx-runtime': jsxRuntime,
        'next/navigation': { useRouter: () => ({ refresh() {} }) },
        '@/components/ui/toast': { useToast: () => ({ warning: msg => notices.push(msg) }) },
        '@/lib/borrower-type': borrower,
        './actions': actions,
        './review': review,
    }).default
    const preview = () => dialog({
        decision: { kind: 'approve', rows },
        cancel: () => { cancelled = true },
        done: messages => { failures = messages },
    })
    const firstPreview = preview()
    assert.ok(renderToStaticMarkup(firstPreview).includes(review.missingIdNotice))
    const html = renderToStaticMarkup(firstPreview)
    assert.match(html, /Applicant 0 · นักศึกษา/)
    assert.match(html, /Applicant 1 · อาจารย์/)
    firstPreview.props.onCancel({ preventDefault() {} })
    assert.equal(cancelled, true)
    assert.deepEqual(reviews, [])
    await preview().props.children.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(reviews.map(item => item.p_request_id), [requestId, secondRequestId])
    assert.match(notices[0], /1 จาก 2/)
    assert.equal(failures.length, 1)
    assert.match(failures[0], /test0@example.invalid/)
})

test('new accounts are excluded from type-only selection and start unchecked', () => {
    const list = compileModule('../../app/admin/users/review-list.tsx')({
        react: React,
        'react/jsx-runtime': jsxRuntime,
        '@/lib/borrower-type': borrower,
        './review': review,
        './review-dialog': {},
    }).default
    const row = {
        id: applicantId, user_type_request_id: requestId, pending_user_type: 'student',
        email: 'applicant@example.invalid', history: [], status: 'pending',
    }
    const html = renderToStaticMarkup(React.createElement(list, { rows: [row] }))
    assert.match(html, /type="checkbox"[^>]+disabled/)
    assert.doesNotMatch(html, /checked=""/)
    assert.match(html, /ตรวจบัญชีและประเภท/)
    assert.match(html, /ทบทวนก่อนอนุมัติ \(0\)/)
})

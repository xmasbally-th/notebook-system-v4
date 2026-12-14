import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createJiti } from 'jiti'
import ts from 'typescript'

const workspace = fileURLToPath(new URL('../../', import.meta.url))
const jiti = createJiti(import.meta.url, { alias: { '@': workspace } })
const schemas = await jiti.import('../../lib/schemas/profileSchema.ts')
const source = readFileSync(new URL('../../app/register/actions.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } })
const loadActions = compileFunction(outputText, ['exports', 'require', 'process', 'fetch'])
const userId = '89000000-0000-4000-8000-000000000001'

function registrationForm(type = 'student') {
    const form = new FormData()
    for (const [key, value] of Object.entries({
        title: 'นาย', 'first-name': 'ทดสอบ', 'last-name': 'ระบบ', phone: '0801234567',
        department: '89000000-0000-4000-8000-000000000002', 'user-id': 'S001', 'user-type': type
    })) form.set(key, value)
    form.set('cf-turnstile-response', 'fixture-verification')
    return form
}

async function fixture(currentProfile, { updateError = null, requestError = null, secret = 'fixture-secret', verify = () => Response.json({ success: true }) } = {}) {
    const calls = []
    const client = {
        auth: { getUser: async () => ({ data: { user: { id: userId } }, error: null }) },
        from(table) {
            assert.equal(table, 'profiles')
            return {
                select(columns) {
                    return {
                        eq(_column, id) {
                            assert.equal(id, userId)
                            return {
                                single: async () => ({
                                    data: columns.startsWith('status') ? currentProfile : null,
                                    error: null
                                })
                            }
                        }
                    }
                },
                update(fields) {
                    calls.push({ operation: 'contact', fields })
                    return { eq: async () => ({ error: updateError }) }
                }
            }
        },
        rpc(name, parameters) {
            calls.push({ operation: 'rpc', name, parameters })
            return {
                single: async () => ({
                    data: requestError ? null : {
                        ...currentProfile,
                        status: currentProfile.status === 'approved' ? 'approved' : 'pending',
                        pending_user_type: parameters.p_user_type
                    },
                    error: requestError
                })
            }
        },
    }
    const imports = {
        '@/lib/app-url': { getAppUrl: () => 'http://localhost:3000' },
        '@/lib/notifications': {},
        '@/lib/serverNotify': { notifyAndLog: async () => {} },
        '@/lib/supabase/server': { createClient: async () => client },
        'next/headers': { headers: async () => new Headers() },
        '@/lib/schemas': schemas
    }
    imports['@/lib/borrower-type'] = await jiti.import('../../lib/borrower-type.ts')
    const actions = {}
    loadActions(actions, key => {
        assert(key in imports, 'Unexpected import ' + key)
        return imports[key]
    }, { env: { TURNSTILE_SECRET_KEY: secret } }, verify)
    return { actions, calls }
}

test('a missing Turnstile secret or response blocks profile writes', async () => {
    for (const secret of ['', 'fixture-secret']) {
        const { actions, calls } = await fixture({ status: 'pending' }, { secret })
        const form = registrationForm()
        if (secret) form.delete('cf-turnstile-response')
        assert.match((await actions.completeRegistrationAction({}, form)).error, /Security Check Failed/)
        assert.equal(calls.length, 0)
    }
})

test('Turnstile must confirm success on a successful HTTP response before any profile write', async () => {
    for (const response of [Response.json({ success: false }), Response.json({ success: true }, { status: 503 })]) {
        const { actions, calls } = await fixture({ status: 'pending' }, { verify: () => response })
        assert.match((await actions.completeRegistrationAction({}, registrationForm())).error, /Security Check Failed/)
        assert.equal(calls.length, 0)
    }
})

test('a corrected application needs a fresh Turnstile response and only requests the type once', async () => {
    const used = new Set()
    const { actions, calls } = await fixture({ status: 'pending', user_type: null }, {
        verify: (_url, { body }) => {
            const token = body.get('response')
            const success = Boolean(token) && !used.has(token)
            used.add(token)
            return Response.json({ success })
        }
    })
    const form = registrationForm()
    form.set('phone', '123')
    const invalid = await actions.completeRegistrationAction({}, form)
    assert.match(invalid.error, /10 หลัก/)
    form.set('phone', '0801234567')
    const duplicate = await actions.completeRegistrationAction(invalid, form)
    assert.match(duplicate.error, /Security Check Failed/)
    assert.equal(calls.length, 0)
    form.set('cf-turnstile-response', 'second-verification')
    const saved = await actions.completeRegistrationAction(duplicate, form)
    assert.deepEqual(saved, { success: true, next: 'pending-approval' })
    assert.deepEqual(calls.map(call => call.operation), ['contact', 'rpc'])
    assert.equal(calls[1].parameters.p_user_type, 'student')
    assert.ok(!('user_type' in calls[0].fields))
})

test('a new applicant submits contact data and requests approval without writing an effective type', async t => {
    t.mock.method(console, 'warn', () => {})
    const { actions, calls } = await fixture({ status: 'pending', user_type: null, pending_user_type: null })
    assert.deepEqual(await actions.completeRegistrationAction({}, registrationForm('lecturer')), {
        success: true, next: 'pending-approval'
    })
    assert.equal(calls[0].operation, 'contact')
    assert(!('user_type' in calls[0].fields))
    assert(!('status' in calls[0].fields))
    assert.deepEqual(calls[1], {
        operation: 'rpc', name: 'submit_borrower_type_request', parameters: { p_user_type: 'lecturer' }
    })
})

test('completing contact details cannot replace an existing approved borrower type', async t => {
    t.mock.method(console, 'warn', () => {})
    const { actions, calls } = await fixture({ status: 'approved', user_type: 'student', pending_user_type: null })
    assert.deepEqual(await actions.completeRegistrationAction({}, registrationForm('staff')), {
        success: true, next: 'return'
    })
    assert.deepEqual(calls.map(call => call.operation), ['contact'])
    assert(!('user_type' in calls[0].fields))
})

test('an approved account awaiting its first approved type can reach its profile', async t => {
    t.mock.method(console, 'warn', () => {})
    const { actions, calls } = await fixture({ status: 'approved', user_type: null, pending_user_type: 'student' })
    assert.deepEqual(await actions.completeRegistrationAction({}, registrationForm()), {
        success: true, next: 'profile'
    })
    assert.deepEqual(calls.map(call => call.operation), ['contact'])
})

test('a rejected applicant uses the request RPC to resubmit instead of writing account status', async t => {
    t.mock.method(console, 'warn', () => {})
    const { actions, calls } = await fixture({ status: 'rejected', user_type: null, pending_user_type: null })
    assert.deepEqual(await actions.completeRegistrationAction({}, registrationForm()), {
        success: true, next: 'pending-approval'
    })
    assert(!('status' in calls[0].fields))
    assert(!('reject_reason' in calls[0].fields))
    assert.equal(calls[1].name, 'submit_borrower_type_request')
})

test('an invalid requested type is rejected before updating profile contact details', async t => {
    t.mock.method(console, 'warn', () => {})
    const { actions, calls } = await fixture({ status: 'pending', user_type: null })
    const result = await actions.completeRegistrationAction({}, registrationForm('admin'))
    assert(result.error)
    assert.deepEqual(calls, [])
})

test('an approved borrower requests a change using only the requested type', async () => {
    const { actions, calls } = await fixture({ status: 'approved', user_type: 'student' })
    assert.deepEqual(await actions.requestBorrowerTypeAction('lecturer'), { success: true })
    assert.deepEqual(calls, [{
        operation: 'rpc', name: 'submit_borrower_type_request', parameters: { p_user_type: 'lecturer' }
    }])
})

test('a rejected borrower request response is shown as an error without claiming success', async () => {
    const { actions, calls } = await fixture({ status: 'approved', user_type: 'student' }, {
        requestError: { code: '42501', message: 'not authorized' }
    })
    assert.deepEqual(await actions.requestBorrowerTypeAction('lecturer'), {
        error: 'ส่งคำขอประเภทผู้ยืมไม่สำเร็จ กรุณาลองใหม่'
    })
    assert.equal(calls.length, 1)
})

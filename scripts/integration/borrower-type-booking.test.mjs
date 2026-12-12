import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

function actionFixture(file, userType, status = 'approved') {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } })
    let policyReads = 0
    let profileReads = 0
    const client = {
        auth: { getUser: async () => ({ data: { user: { id: 'fixture-user' } } }) },
        from(table) {
            assert.equal(table, 'profiles')
            profileReads++
            return {
                select() { return this },
                eq() { return this },
                async single() { return { data: { id: 'fixture-user', status, user_type: userType, role: 'user' }, error: null } },
            }
        },
    }
    const imports = {
        '@/lib/supabase/server': { createClient: async () => client },
        '@/lib/app-url': {},
        '@/lib/cron/outbox': {},
        '@/lib/notifications': {},
        '@/lib/serverNotify': {},
        'next/cache': {},
        '@/lib/formatThaiDate': {},
        '@/lib/schemas': {
            parseLoanFormData: () => ({ success: false, error: { issues: [{ message: 'invalid form' }] } }),
            parseReservationFormData: () => ({ success: false, error: { issues: [{ message: 'invalid form' }] } }),
        },
        '@/lib/domain': {},
        '@/lib/auth-guard': {},
        '@/lib/counter-session': {},
        '@/lib/domain/borrower-booking-policy': { checkBookingWindowAndEvaluation: () => { policyReads++; throw Error('unexpected') } },
    }
    const guard = readFileSync(new URL('../../lib/auth-guard.ts', import.meta.url), 'utf8')
    const compiled = ts.transpileModule(guard, { compilerOptions: { module: ts.ModuleKind.CommonJS } })
    compileFunction(compiled.outputText, ['exports', 'require'])(imports['@/lib/auth-guard'], key => imports[key])
    const exports = {}
    compileFunction(outputText, ['exports', 'require'])(exports, name => {
        assert(name in imports, 'Unexpected import: ' + name)
        return imports[name]
    })
    return { exports, getPolicyReads: () => policyReads, getProfileReads: () => profileReads }
}

for (const [file, action, args] of [
    ['../../app/equipment/actions.ts', 'submitLoanRequest', [null, new FormData()]],
    ['../../app/reservations/actions.ts', 'submitReservationRequest', [new FormData()]],
]) {
    test(`${action} requires an approved borrower type before reading booking policy`, async () => {
        const fixture = actionFixture(file, null)
        const result = await fixture.exports[action](...args)
        assert.match(result.error, /ประเภทผู้ยืม.*อนุมัติ/)
        assert.equal(fixture.getPolicyReads(), 0)
    })

    test(`${action} retains normal form validation for an approved type`, async () => {
        const fixture = actionFixture(file, 'student')
        const result = await fixture.exports[action](...args)
        assert.equal(result.error, 'invalid form')
        assert.equal(fixture.getProfileReads(), 1)
    })

    test(`${action} still blocks a suspended account with an approved type`, async () => {
        const fixture = actionFixture(file, 'student', 'rejected')
        const result = await fixture.exports[action](...args)
        assert.match(result.error, /บัญชี.*อนุมัติ/)
        assert.equal(fixture.getProfileReads(), 1)
        assert.equal(fixture.getPolicyReads(), 0)
    })
}

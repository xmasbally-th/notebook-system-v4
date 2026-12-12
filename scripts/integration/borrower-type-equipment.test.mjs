import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import test from 'node:test'
import ts from 'typescript'

const nodeRequire = createRequire(import.meta.url)
const compilerOptions = {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true
}

function load(path, imports = {}) {
    const source = readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions })
    const exports = {}
    compileFunction(outputText, ['exports', 'require'])(exports, name =>
        Object.hasOwn(imports, name) ? imports[name] : nodeRequire(name))
    return exports
}

const equipmentId = '89000000-0000-4000-8000-000000000009'
const approvedAccount = { status: 'approved', role: 'user' }
const legacyAccount = { ...approvedAccount, user_type: null, pending_user_type: 'staff' }
const pendingChange = { ...approvedAccount, user_type: 'student', pending_user_type: 'lecturer' }
const borrowerTypes = load('lib/borrower-type.ts')
const authReturn = load('lib/auth-return.ts')
const Link = ({ href, children }) => createElement('a', { href }, children)
const mockForm = kind => ({ userType }) => createElement('div', { 'data-form': kind, 'data-type': userType })

async function equipmentPage(profile, search = {}) {
    const equipment = { id: equipmentId, name: 'Synthetic equipment', status: 'ready', images: [] }
    const { default: Page } = load('app/equipment/[id]/page.tsx', {
        '@/lib/supabase/server': { createClient: async () => ({
            auth: { getUser: async () => ({ data: { user: { id: 'synthetic-borrower' } } }) },
            from: table => ({
                select: () => ({
                    eq: () => ({
                        maybeSingle: () => ({
                            overrideTypes: async () => ({ data: table === 'profiles' ? profile : equipment, error: null })
                        })
                    })
                })
            })
        }) },
        '@/lib/auth-return': authReturn,
        '@/lib/borrower-type': borrowerTypes,
        '@/lib/counter-session': { verifyCounterToken: (token, id) => token === 'fixture-qr' && equipmentId === id },
        'next/link': Link,
        '@/components/ui/AppImage': props => createElement('img', props),
        './loan-form': mockForm('loan'),
        './reservation-form': mockForm('reservation'),
        './borrow-tabs': ({ loanForm, reservationForm }) => createElement(Fragment, null, loanForm, reservationForm),
    })
    return renderToStaticMarkup(await Page({
        params: Promise.resolve({ id: equipmentId }),
        searchParams: Promise.resolve(search)
    }))
}

function profileReturn(html) {
    const result = /href="(\/profile(?:\?[^"]*)?)"/.exec(html)
    assert.ok(result, 'Expected a link to profile approval')
    return new URL(result[1], 'https://fixture.invalid').searchParams.get('redirect')
}

test('approved legacy borrower waits without forms and can return through a fresh QR token', async () => {
    const html = await equipmentPage(legacyAccount, { mode: 'counter', token: 'fixture-qr' })
    assert.doesNotMatch(html, /data-form=/)
    assert.match(html, /กำลังรอผู้ดูแลระบบอนุมัติ/)
    assert.equal(profileReturn(html), '/eq/' + equipmentId)
    assert.doesNotMatch(html, /fixture-qr/)
})

test('approved borrower with no request retains the ordinary equipment destination', async () => {
    const html = await equipmentPage({ ...legacyAccount, pending_user_type: null })
    assert.doesNotMatch(html, /data-form=/)
    assert.equal(profileReturn(html), '/equipment/' + equipmentId)
})

test('pending type change still uses the effective approved type for both equipment forms', async () => {
    const html = await equipmentPage(pendingChange)
    assert.match(html, /data-form="loan" data-type="student"/)
    assert.match(html, /data-form="reservation" data-type="student"/)
    assert.doesNotMatch(html, /data-type="lecturer"/)
})

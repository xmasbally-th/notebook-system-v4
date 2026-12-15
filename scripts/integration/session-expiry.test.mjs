import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'
import { fileURLToPath } from 'node:url'
import nextHeaders from 'next/headers.js'
import { NextRequest } from 'next/server.js'

// Exercise the real SSR cookie adapter and Auth SDK without a network or database.
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://fixture.supabase.invalid'
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'offline-only'
const load = createJiti(import.meta.url, { alias: { '@': fileURLToPath(new URL('../../', import.meta.url)) } })
const { middleware } = await load.import('../../middleware.ts')
const { getSessionReturnPath } = await load.import('../../lib/auth-return.ts')
const origin = 'https://app.invalid'
const sessionName = 'sb-fixture-auth-token'
const verifier = sessionName + '-code-verifier'
const expired = { access_token: 'expired', refresh_token: 'old', expires_at: 1 }
const current = { access_token: 'current', refresh_token: 'new', expires_at: 4102444800, user: { id: 'member' } }
const cookie = session => sessionName + '=base64-' + Buffer.from(JSON.stringify(session)).toString('base64url')
const request = (path, cookies) => middleware(new NextRequest(origin + path, { headers: { cookie: cookies } }))

function mockAuth(t, refreshStatus = 200, userStatus = 200) {
    const calls = []
    const json = (status, data) => Response.json(data, { status })
    // The Auth SDK logs rejected refreshes while notifying its initial session subscribers.
    if (refreshStatus !== 200) t.mock.method(console, 'error', error => {
        assert.equal(error.name, 'AuthApiError')
        assert.equal(error.status, refreshStatus)
    })
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const { origin, pathname } = new URL(url)
        assert.equal(origin, process.env.NEXT_PUBLIC_SUPABASE_URL)
        calls.push(pathname)
        if (pathname === '/auth/v1/token') {
            return refreshStatus === 200
                ? json(200, { ...current, expires_in: 3600 })
                : json(refreshStatus, { error_code: refreshStatus === 400 ? 'refresh_token_not_found' : 'temporarily_unavailable' })
        }
        if (pathname === '/auth/v1/user') {
            assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer current')
            return json(userStatus, { id: 'member' })
        }
        assert.equal(pathname, '/rest/v1/profiles')
        return json(200, [{ status: 'approved', role: 'user' }])
    })
    return calls
}

test('a Google callback exchanges only PKCE and replaces expired chunks without a concurrent refresh', async t => {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push(new URL(url).searchParams.get('grant_type'))
        assert.equal(JSON.parse(options.body).code_verifier, 'pkce')
        return Response.json({ ...current, expires_in: 3600 })
    })
    const path = '/auth/callback?code=test&next=%2Feq%2Fone'
    const previous = cookie(expired).split('=')[1]
    const jar = new Map([
        [sessionName + '.0', previous.slice(0, 12)], [sessionName + '.1', previous.slice(12)],
        [verifier, 'pkce'], ['other', 'keep'],
    ])
    t.mock.method(nextHeaders, 'cookies', async () => ({
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        set: (name, value, options) => options.maxAge === 0 ? jar.delete(name) : jar.set(name, value),
    }))
    const res = await request(path, [...jar].map(([key, value]) => key + '=' + value).join('; '))
    assert.equal(res.status, 200)
    assert.deepEqual(calls, [])
    assert.equal(res.headers.has('set-cookie'), false)
    const { GET } = load('../../app/auth/callback/route.ts')
    const result = await GET(new Request(origin + path))
    assert.equal(result.headers.get('location'), '/eq/one')
    assert.deepEqual(calls, ['pkce'])
    assert.equal(jar.get('other'), 'keep')
    assert.ok(jar.get(sessionName))
    assert.equal(jar.size, 2)
})

test('an invalid refresh clears only the old session and preserves a pending PKCE flow', async t => {
    const calls = mockAuth(t, 400)
    const res = await request('/eq/one', cookie(expired) + '; ' + verifier + '=pkce')
    assert.deepEqual(calls, ['/auth/v1/token'])
    assert.equal(res.status, 307)
    assert.equal(res.headers.get('location'), origin + '/login?redirect=%2Feq%2Fone')
    assert.equal(res.cookies.get(sessionName)?.maxAge, 0)
    assert.equal(res.cookies.has(verifier), false)
    assert.match(res.headers.get('cache-control'), /no-store/)
})

test('a temporary Auth failure blocks access without expiring cookies or redirecting to login', async t => {
    for (const status of [429, 500]) {
        const calls = mockAuth(t, status)
        const res = await request('/eq/one', cookie(expired))
        assert.deepEqual(calls, ['/auth/v1/token'])
        assert.equal(res.status, 503)
        assert.equal(res.headers.has('location'), false)
        assert.equal(res.headers.has('set-cookie'), false)
        assert.match(res.headers.get('cache-control'), /no-store/)
    }
    mockAuth(t, 200, 503)
    const res = await request('/equipment/two', cookie(current))
    assert.equal(res.status, 503)
    assert.equal(res.headers.has('set-cookie'), false)
})

test('a temporary user lookup failure retains a successful token rotation for the retry', async t => {
    const calls = mockAuth(t, 200, 503)
    const res = await request('/eq/one', cookie(expired))
    assert.deepEqual(calls, ['/auth/v1/token', '/auth/v1/user'])
    assert.equal(res.status, 503)
    assert.ok(res.cookies.get(sessionName)?.value)
    assert.notEqual(res.cookies.get(sessionName)?.value, cookie(expired).split('=')[1])
})

test('rotating an expired session verifies the new user and forwards the refreshed cookie', async t => {
    const calls = mockAuth(t)
    const res = await request('/eq/one', cookie(expired))
    assert.deepEqual(calls, ['/auth/v1/token', '/auth/v1/user', '/rest/v1/profiles'])
    assert.equal(res.status, 200)
    assert.ok(res.cookies.get(sessionName)?.value)
    assert.notEqual(res.cookies.get(sessionName)?.value, cookie(expired).split('=')[1])
})

test('two signed-out tabs keep distinct equipment URLs through login and reuse the verified session', async t => {
    const calls = mockAuth(t)
    const paths = ['/eq/one', '/equipment/two?mode=counter&token=synthetic']
    const prompts = await Promise.all(paths.map(path => request(path, '')))
    assert.deepEqual(calls, [])
    const resumed = await Promise.all(prompts.map(async (res, i) => {
        const login = new URL(res.headers.get('location'))
        assert.equal(login.pathname, '/login')
        assert.equal(getSessionReturnPath(login), paths[i])
        const signedIn = await request(login.pathname + login.search, cookie(current))
        return signedIn.headers.get('location')
    }))
    assert.deepEqual(resumed, paths.map(path => origin + path))
    assert.deepEqual(calls, ['/auth/v1/user', '/auth/v1/user'])
})

test('signing out on QR, profile setup or pending pages preserves only local return paths', () => {
    for (const path of ['/eq/one', '/equipment/two?mode=counter&token=synthetic']) {
        assert.equal(getSessionReturnPath(new URL(origin + path)), path)
        for (const page of ['/register/complete-profile', '/pending-approval', '/profile']) {
            const location = new URL(origin + page)
            location.searchParams.set('redirect', path)
            assert.equal(getSessionReturnPath(location), path)
        }
    }
    for (const unsafe of ['/login', '//outside.invalid', 'https://outside.invalid']) {
        const location = new URL(origin + '/login')
        location.searchParams.set('redirect', unsafe)
        assert.equal(getSessionReturnPath(location), null)
    }
})

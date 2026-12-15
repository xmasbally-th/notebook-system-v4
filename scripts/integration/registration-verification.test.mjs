import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../../app/register/actions.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } })
const load = compileFunction(outputText, ['exports', 'require', 'process', 'fetch', 'console'])

async function submit(secret, token, verify) {
    const calls = []
    const messages = []
    const actions = {}
    const server = { createClient: async () => {
        calls.push('auth')
        return { auth: { getUser: async () => ({ data: { user: null }, error: null }) } }
    } }
    const imports = {
        '@/lib/supabase/server': server,
        'next/headers': { headers: async () => new Headers() },
        '@/lib/serverNotify': {}, '@/lib/schemas': {}, '@/lib/app-url': {}, '@/lib/borrower-type': {}
    }
    load(actions, name => {
        assert.ok(Object.hasOwn(imports, name), name)
        return imports[name]
    }, { env: { TURNSTILE_SECRET_KEY: secret } }, (_url, { signal }) => {
        calls.push(signal instanceof AbortSignal ? 'verify' : 'unbounded')
        return verify()
    }, { error: (...args) => messages.push(...args) })
    const form = new FormData()
    if (token != null) form.set('cf-turnstile-response', token)
    const result = await actions.completeRegistrationAction({}, form)
    return { calls, messages, result }
}

test('absent Turnstile configuration or invalid form data stops before network and profile access', async () => {
    for (const [key, token] of [[undefined, 'value'], ['  ', 'value'], ['test', null], ['test', ' '], ['test', new Blob()]]) {
        const { calls, result } = await submit(key, token, () => Response.json({ success: true }))
        assert.deepEqual(calls, [])
        assert.match(result.error, /Security Check Failed/)
    }
})

test('Turnstile timeouts, malformed responses and failed checks cannot reach profile access', async () => {
    for (const verify of [
        () => { throw new DOMException('private-test-message', 'TimeoutError') },
        () => new Response('not JSON'),
        () => Response.json({ success: 'true' }),
        () => Response.json({ success: false }),
        () => Response.json({ success: true }, { status: 503 })
    ]) {
        const { calls, result, messages } = await submit('test', 'value', verify)
        assert.match(result.error, /Security Check Failed/)
        assert.deepEqual(calls, ['verify'])
        assert.ok(!messages.join(' ').includes('private-test-message'))
    }
})

test('confirmed Turnstile still requires a signed-in account', async () => {
    const { calls, result } = await submit('test', 'value', () => Response.json({ success: true }))
    assert.deepEqual(calls, ['verify', 'auth'])
    assert.match(result.error, /เข้าสู่ระบบ/)
})

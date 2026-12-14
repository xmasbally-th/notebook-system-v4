import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

function load(file, imports) {
    const source = readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } })
    const result = {}
    compileFunction(outputText, ['exports', 'require'])(result, key => {
        assert.ok(Object.hasOwn(imports, key), key)
        return imports[key]
    })
    return result
}

function settings(profile) {
    const reads = []
    const client = {
        auth: {
            getUser: async () => {
                reads.push('auth')
                return { data: { user: profile ? { id: 'verified' } : null }, error: null }
            }
        },
        from(table) {
            reads.push(table)
            return {
                select: () => ({
                    eq: (column, id) => {
                        assert.equal(column, 'id')
                        assert.equal(id, table === 'profiles' ? 'verified' : 1)
                        return { single: async () => ({
                            data: table === 'profiles' ? profile : { welpru_api_key: 'test-only', opening_time: '09:00' }
                        }) }
                    }
                })
            }
        }
    }
    const imports = { '@/lib/supabase/server': { createClient: async () => client } }
    const guard = load('lib/auth-guard.ts', imports)
    const actions = load('app/admin/settings/actions.ts', {
        ...imports, '@/lib/auth-guard': guard, '@/lib/notifications': {}, 'next/cache': {}
    })
    return { reads, actions }
}

test('settings cannot read private configuration without a verified, approved admin', async () => {
    for (const profile of [null, { role: 'user', status: 'approved' }, { role: 'admin', status: 'pending' }]) {
        const { reads, actions } = settings(profile)
        const result = await actions.getSystemConfigForAdmin()
        assert.equal(result.success, false)
        assert.equal(result.data, null)
        assert.deepEqual(reads, profile ? ['auth', 'profiles'] : ['auth'])
    }
})

test('settings verify the admin before reading configuration and mask credentials', async () => {
    const { reads, actions } = settings({ role: 'admin', status: 'approved' })
    const result = await actions.getSystemConfigForAdmin()
    assert.deepEqual(reads, ['auth', 'profiles', 'system_config'])
    assert.equal(result.success, true)
    assert.equal(result.data.opening_time, '09:00')
    assert.match(result.data.welpru_api_key, /^•+$/)
})

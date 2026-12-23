// Disposable Storage API with a public equipment-images bucket and synthetic accounts.
// Run with node scripts/integration/local-storage.mjs. Never use a hosted endpoint.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const root = process.env.LOCAL_STORAGE_URL
assert.match(root ?? '', /^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/storage\/v1)?$/)
const roles = ['anon', 'user', 'staff', 'pending_admin', 'admin']
const tokens = Object.fromEntries(roles.map(r => [r, process.env['LOCAL_STORAGE_' + r.toUpperCase()]]))
assert.ok(roles.every(role => tokens[role]) && new Set(Object.values(tokens)).size === roles.length)

const prefix = 'equipment/qa-' + randomUUID()
const path = 'object/equipment-images/' + prefix + '.webp'
const original = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
const changed = Buffer.concat([original, Buffer.from('replacement')])

async function send(role, method, route, body, upsert = false) {
    const listing = route.startsWith('object/list/')
    const headers = role ? { apikey: tokens.anon, authorization: 'Bearer ' + tokens[role] } : {}
    if (body) headers['content-type'] = listing ? 'application/json' : 'image/webp'
    if (upsert) headers['x-upsert'] = 'true'
    return fetch(root + '/' + route, {
        method, body, headers, redirect: 'error', signal: AbortSignal.timeout(10000)
    })
}

async function expectFile(bytes) {
    const response = await send(null, 'GET', path.replace('object/', 'object/public/'))
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
}

async function list(role) {
    const res = await send(role, 'POST', 'object/list/equipment-images',
        JSON.stringify({ prefix: 'equipment/', search: prefix.split('/')[1] }))
    assert.ok(res.ok, role + ' list request failed')
    return res.json()
}

async function denied(role, method, route, body, upsert) {
    const res = await send(role, method, route, body, upsert)
    const detail = await res.json().catch(() => ({}))
    assert.ok(!res.ok && [403, 404].includes(Number(detail.statusCode ?? res.status)),
        role + ' unexpected ' + method + ' response ' + res.status)
}

assert.ok((await send('admin', 'POST', path, original)).ok, 'Approved admin upload failed')
try {
    await expectFile(original)
    assert.equal((await list('admin')).length, 1)
    for (const role of roles.filter(r => r !== 'admin')) {
        assert.deepEqual(await list(role), [])
        await denied(role, 'POST', path + '.new.webp', changed)
        await denied(role, 'PUT', path, changed)
        await denied(role, 'POST', path, changed, true)
        await denied(role, 'DELETE', path)
        await expectFile(original)
        console.log('PASS', role, 'cannot list, insert, update, upsert or delete')
    }
    assert.ok((await send('admin', 'PUT', path, changed)).ok)
    await expectFile(changed)
    assert.ok((await send('admin', 'POST', path, original, true)).ok)
    await expectFile(original)
} finally {
    await send('admin', 'DELETE', path + '.new.webp')
    assert.ok((await send('admin', 'DELETE', path)).ok, 'Admin cleanup failed')
}
assert.deepEqual(await list('admin'), [])
console.log('PASS approved admin operations and public URL')

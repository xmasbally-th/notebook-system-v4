import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'
import { createHmac } from 'node:crypto'

const load = createJiti(import.meta.url)
const { verifyCounterToken, generateCounterToken } = await load.import('../../lib/counter-session.ts')
const { parseEquipmentCode } = await load.import('../../lib/qr-scan-resolver.ts')
const { getAppUrl } = await load.import('../../lib/app-url.ts')
const id = 'a275a163-a5b4-469f-a85e-681673e7037e'
const key = 'synthetic-qr-test-only'

test('both printed URLs select the same complete identifier', () => {
    for (const host of ['notebook-system-v4.vercel.app', 'loan.melimit.cc']) {
        assert.deepEqual(parseEquipmentCode(`https://${host}/eq/${id}`), { value: id, isId: true })
        assert.equal(parseEquipmentCode(`https://${host}/eq/${id}7`).isId, false)
        assert.equal(parseEquipmentCode(`https://${host}/eq/7440-001-012-65154-150`).value, '7440-001-012-65154-150')
    }
})

test('C and rollback share the same equipment-bound QR token format and 20 minute lifetime', t => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = key
    let now = 1800000000000
    t.mock.method(Date, 'now', () => now)
    const token = generateCounterToken(id)
    const mac = createHmac('sha256', key).update(`equipment:${id}:${now}`).digest('hex').slice(0, 16)
    assert.equal(token, `eq_${id}_${now}_${mac}`)
    assert.equal(verifyCounterToken(token, id), true)
    assert.equal(verifyCounterToken(token, 'other'), false)
    assert.equal(verifyCounterToken(token + '_extra', id), false)
    assert.equal(verifyCounterToken(null, id), false)
    now += 20 * 60000 + 1
    assert.equal(verifyCounterToken(token, id), false)
})

test('a missing signing key disables issue and verification', () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = key
    const token = generateCounterToken(id)
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    assert.equal(generateCounterToken(id), null)
    assert.equal(verifyCounterToken(token, id), false)
})

test('notification URLs prefer the configured app and normalize trailing slashes', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://loan.melimit.cc/'
    process.env.VERCEL_URL = 'preview.example.invalid'
    assert.equal(getAppUrl(), 'https://loan.melimit.cc')
    delete process.env.NEXT_PUBLIC_APP_URL
    assert.equal(getAppUrl(), 'https://preview.example.invalid')
    delete process.env.VERCEL_URL
    assert.equal(getAppUrl(), 'http://localhost:3000')
})

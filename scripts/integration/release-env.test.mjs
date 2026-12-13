import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../check-release-env.mjs', import.meta.url))
const fixture = {
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-public',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service',
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'test-site',
    TURNSTILE_SECRET_KEY: 'test-turnstile',
    CRON_SECRET: 'a'.repeat(32),
    NOTIFICATION_OUTBOX_SECRET: 'b'.repeat(32),
}

test('release check rejects missing, weak and shared credentials without echoing values', () => {
    for (const overrides of [{}, { CRON_SECRET: '' }, { NOTIFICATION_OUTBOX_SECRET: 'too-short' },
        { CRON_SECRET: fixture.NOTIFICATION_OUTBOX_SECRET + ' ' }, { TURNSTILE_SECRET_KEY: fixture.SUPABASE_SERVICE_ROLE_KEY }]) {
        const env = { ...fixture, ...overrides }
        const result = spawnSync(process.execPath, [script], { env, encoding: 'utf8' })
        assert.equal(result.status, Object.keys(overrides).length ? 1 : 0)
        for (const value of Object.values(env).filter(Boolean)) assert.ok(!(result.stdout + result.stderr).includes(value))
    }
})

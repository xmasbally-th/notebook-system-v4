import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createServerClient } from '@supabase/ssr';

export const fixtureOrigin = 'http://127.0.0.1:55421';
export const workerOrigin = 'http://127.0.0.1:5013';
export const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function loadFixture(fixturePath) {
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
    assert.equal(fixture.url === fixtureOrigin, true, 'Use the dedicated local Supabase fixture');
    assert.ok(fixture.anonKey, 'The fixture must have an anonymous key');
    assert.ok(uuidPattern.test(fixture.equipmentId), 'The fixture must identify its equipment');
    for (const role of ['user', 'staff', 'admin']) {
        const account = fixture.users?.[role];
        assert.ok(account?.email?.endsWith('@example.test') && account.password && uuidPattern.test(account.id),
            `The fixture must identify a synthetic ${role} account`);
    }
    return fixture;
}

export async function signIn(fixture, role) {
    const cookies = new Map();
    const client = createServerClient(fixtureOrigin, fixture.anonKey, {
        cookies: {
            getAll: () => [...cookies].map(([name, value]) => ({ name, value })),
            setAll: values => values.forEach(({ name, value }) => cookies.set(name, value)),
        },
    });
    const { email, password } = fixture.users[role];
    const { error } = await client.auth.signInWithPassword({ email, password });
    assert.ok(!error && cookies.size > 0, `Local fixture sign-in failed for ${role}`);
    return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}

export function requestWorker(path, { cookie, ...options } = {}) {
    return fetch(workerOrigin + path, {
        ...options,
        headers: { ...(cookie && { cookie }), ...options.headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(20000),
    });
}

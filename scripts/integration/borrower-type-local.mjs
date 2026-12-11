import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { fixtureOrigin, loadFixture, requestWorker, signIn, workerOrigin } from './local-fixture.mjs';

const [fixturePath, metadataPath] = process.argv.slice(2);
assert.ok(fixturePath && metadataPath, 'Provide the dedicated local fixture and status files');
const fixture = loadFixture(fixturePath);
const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
assert.equal(metadata.API_URL, fixtureOrigin, 'Refuse non-local database');
assert.ok(metadata.SERVICE_ROLE_KEY);
const service = createClient(fixtureOrigin, metadata.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const { data: config, error: configError } = await service.from('system_config').select('*').eq('id', 1).single();
assert.ifError(configError);
assert.equal(config.discord_notifications_enabled, false);
assert.equal(config.welpru_notifications_enabled, false);
assert.equal(Object.entries(config).some(([key, value]) =>
    (key.startsWith('discord_webhook_') || key === 'welpru_api_key') && Boolean(value)), false);

async function profile(id) {
    const { data, error } = await service.from('profiles')
        .select('id,status,role,user_type,pending_user_type,user_type_request_id,rejected_user_type,user_type_reject_reason')
        .eq('id', id).single();
    assert.ifError(error);
    return data;
}

async function userClient(account) {
    assert.ok(account.email.endsWith('@example.test'));
    const client = createClient(fixtureOrigin, fixture.anonKey, { auth: { persistSession: false } });
    const { error } = await client.auth.signInWithPassword(account);
    assert.ifError(error);
    return client;
}

// The migrated synthetic fixture accounts are explicitly reviewed by its synthetic admin.
const admin = fixture.users.admin;
assert.equal((await profile(admin.id)).role, 'admin');
assert.equal((await profile(admin.id)).status, 'approved');
for (const role of ['admin', 'staff', 'user', 'pending', 'evaluation']) {
    const account = fixture.users[role];
    assert.ok(account?.email?.endsWith('@example.test'));
    let current = await profile(account.id);
    if (!current.user_type && !current.pending_user_type) {
        const client = await userClient(account);
        const { error } = await client.rpc('submit_borrower_type_request', { p_user_type: 'student' });
        assert.ifError(error);
        current = await profile(account.id);
    }
    if (!current.user_type) {
        const { error } = await service.rpc('review_borrower_type_request', {
            p_profile_id: account.id, p_request_id: current.user_type_request_id,
            p_actor_id: admin.id, p_approve: true, p_approve_account: false,
        });
        assert.ifError(error);
    }
}

const actions = JSON.parse(readFileSync(new URL('../../.next/server/server-reference-manifest.json', import.meta.url), 'utf8')).node;
function actionId(path, name) {
    const matches = Object.entries(actions).filter(([, action]) =>
        action.exportedName === name && Object.hasOwn(action.workers, `app${path}/page`));
    assert.equal(matches.length, 1, `Expected one compiled ${name} on ${path}`);
    return matches[0][0];
}
async function invoke(path, name, cookie, args, success) {
    const response = await requestWorker(path, {
        cookie, method: 'POST', headers: {
            accept: 'text/x-component', 'content-type': 'text/plain;charset=UTF-8',
            'next-action': actionId(path, name), origin: workerOrigin,
        }, body: JSON.stringify(args),
    });
    assert.equal(response.status, 200, `${name} via ${path}`);
    const records = new Map();
    for (const line of (await response.text()).split('\n')) {
        const row = /^([0-9a-f]+):(\{.*\})$/i.exec(line);
        if (row) records.set(row[1], JSON.parse(row[2]));
    }
    const id = /^\$@([0-9a-f]+)$/i.exec(records.get('0')?.a)?.[1];
    const result = records.get(id);
    assert.ok(result, `Missing result from ${name}`);
    assert.equal(result.success === true, success, `${name}: ${JSON.stringify(result)}`);
    return result;
}

const suffix = randomUUID();
const synthetic = { email: `borrower-type-${suffix}@example.test`, password: randomUUID() };
const created = await service.auth.admin.createUser({ ...synthetic, email_confirm: true });
assert.ifError(created.error);
synthetic.id = created.data.user.id;
fixture.users.applicant = synthetic;
const applicantCookie = await signIn(fixture, 'applicant');
const staffCookie = await signIn(fixture, 'staff');
const adminCookie = await signIn(fixture, 'admin');
const applicant = await userClient(synthetic);

const spoof = await applicant.from('profiles').update({ user_type: 'lecturer' }).eq('id', synthetic.id);
assert.ok(spoof.error, 'Self-assignment of a type must fail');
await invoke('/pending-approval', 'requestBorrowerTypeAction', applicantCookie, ['student'], true);
let current = await profile(synthetic.id);
assert.equal(current.status, 'pending');
assert.equal(current.user_type, null);
assert.equal(current.pending_user_type, 'student');
const originalRequest = current.user_type_request_id;
await invoke('/pending-approval', 'requestBorrowerTypeAction', applicantCookie, ['lecturer'], true);
current = await profile(synthetic.id);
assert.notEqual(current.user_type_request_id, originalRequest);
const latestRequest = current.user_type_request_id;
const snapshot = { userId: synthetic.id, expectedStatus: 'pending', requestId: latestRequest, isTypeApproved: false };
await invoke('/staff/users', 'updateUserStatus', staffCookie, [snapshot, 'approved'], false);
await invoke('/admin/users', 'updateUserStatus', adminCookie, [{ ...snapshot, requestId: originalRequest }, 'approved'], false);
assert.equal((await profile(synthetic.id)).status, 'pending');
await invoke('/admin/users', 'updateUserStatus', adminCookie, [snapshot, 'approved'], true);
current = await profile(synthetic.id);
assert.equal(current.status, 'approved');
assert.equal(current.user_type, 'lecturer');
assert.equal(current.pending_user_type, null);
await invoke('/admin/users', 'updateUserStatus', adminCookie, [snapshot, 'approved'], false);
console.log('PASS new applicant, tampering, staff denial, stale request and atomic admin account/type approval');

await invoke('/profile', 'requestBorrowerTypeAction', applicantCookie, ['staff'], true);
current = await profile(synthetic.id);
assert.equal(current.user_type, 'lecturer');
assert.equal(current.pending_user_type, 'staff');
await invoke('/admin/users', 'reviewBorrowerTypeRequest', adminCookie,
    [synthetic.id, current.user_type_request_id, 'reject', 'Synthetic rejection'], true);
current = await profile(synthetic.id);
assert.equal(current.user_type, 'lecturer');
assert.equal(current.rejected_user_type, 'staff');
assert.equal(current.user_type_reject_reason, 'Synthetic rejection');
await invoke('/profile', 'requestBorrowerTypeAction', applicantCookie, ['student'], true);
current = await profile(synthetic.id);
await invoke('/admin/users', 'reviewBorrowerTypeRequest', adminCookie,
    [synthetic.id, current.user_type_request_id, 'approve'], true);
assert.equal((await profile(synthetic.id)).user_type, 'student');
console.log('PASS approved type remains in force during change; rejection and later approval');

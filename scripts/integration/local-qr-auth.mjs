import assert from 'node:assert/strict';
import { loadFixture, requestWorker, signIn, uuidPattern, workerOrigin } from './local-fixture.mjs';

const fixture = loadFixture(process.argv[2]);
const qrPath = `/eq/${fixture.equipmentId}`;
const equipmentPath = `/equipment/${fixture.equipmentId}`;

function readRedirect(response) {
    assert.equal(response.status, 307, 'Expected a navigation redirect');
    const location = response.headers.get('location');
    assert.ok(location, 'Expected a redirect destination');
    const target = new URL(location, workerOrigin);
    assert.equal(target.origin, workerOrigin, 'Navigation should remain on the local app');
    return target;
}

const login = readRedirect(await requestWorker(qrPath));
assert.equal(login.pathname, '/login');
assert.equal(login.searchParams.get('redirect'), qrPath, 'Fresh browser should keep the scanned equipment through login');
assert.equal(login.searchParams.has('token'), false);

const cookie = await signIn(fixture, 'user');
const resume = readRedirect(await requestWorker(login.pathname + login.search, { cookie }));
assert.equal(resume.pathname, qrPath, 'An existing signed-in session should resume the QR flow');
const destination = readRedirect(await requestWorker(qrPath, { cookie }));
assert.equal(destination.pathname, equipmentPath);
assert.equal(destination.searchParams.get('mode'), 'counter');
assert.ok(destination.searchParams.get('token'), 'QR should issue its equipment-bound token after login');

if (fixture.returnCode && fixture.returnEquipmentId) {
    const number = encodeURIComponent(fixture.returnCode.toLowerCase());
    const exact = readRedirect(await requestWorker(`/eq/${number}`, { cookie }));
    assert.equal(exact.pathname, `/equipment/${fixture.returnEquipmentId}`);
    assert.ok(exact.searchParams.has('token'));
    const missing = await requestWorker(`/eq/${number}-unknown`, { cookie });
    assert.equal(missing.status, 404, 'Unrecognized printed code should stop before token issuance');
    console.log('PASS Exact printed code resolves case-insensitively, and an unknown code stops at the lookup.');
}

const page = await requestWorker(destination.pathname + destination.search, { cookie });
assert.equal(page.status, 200);
assert.match(await page.text(), /Bench Notebook 1/);
console.log('PASS QR in a fresh browser keeps its destination, then the approved user gets the equipment in counter mode.');

const retry = readRedirect(await requestWorker(`/auth/callback?next=${encodeURIComponent(qrPath)}`));
assert.equal(retry.pathname, '/auth/auth-code-error');
assert.equal(retry.searchParams.get('redirect'), qrPath, 'Retrying sign-in should keep the QR destination');
console.log('PASS Failed OAuth callback keeps the QR destination for retry.');

const unsafeTarget = encodeURIComponent('https://outside.invalid/other');
const rejectedDestination = readRedirect(await requestWorker(`/login?redirect=${unsafeTarget}`, { cookie }));
assert.equal(rejectedDestination.pathname, '/', 'A sign-in return path must stay inside the app');

const pending = fixture.users.pending;
if (pending) {
    assert.ok(pending.email?.endsWith('@example.test') && pending.password && uuidPattern.test(pending.id));
    const pendingCookie = await signIn(fixture, 'pending');
    const hold = readRedirect(await requestWorker(qrPath, { cookie: pendingCookie }));
    assert.equal(hold.pathname, '/pending-approval');
    assert.equal(hold.searchParams.get('redirect'), qrPath);
    assert.equal(hold.searchParams.has('token'), false, 'Waiting users may not get a counter token');
    const approvalPage = await requestWorker(hold.pathname + hold.search, { cookie: pendingCookie });
    let setup;
    if (approvalPage.status === 200) {
        // Next can stream the server redirect inside the page instead of sending HTTP 307.
        const html = await approvalPage.text();
        const target = html.match(/NEXT_REDIRECT;(?:replace|push);([^;]+);307;/)?.[1];
        assert.ok(target, 'The pending page should route incomplete accounts to setup');
        setup = new URL(target, workerOrigin);
        assert.equal(setup.origin, workerOrigin);
    } else {
        setup = readRedirect(approvalPage);
    }
    assert.equal(setup.pathname, '/register/complete-profile');
    assert.equal(setup.searchParams.get('redirect'), qrPath);
    const setupPage = await requestWorker(setup.pathname + setup.search, { cookie: pendingCookie });
    assert.equal(setupPage.status, 200, 'The setup page should not redirect back to pending approval');
    console.log('PASS Pending profile keeps the QR during setup and receives no counter token.');
}

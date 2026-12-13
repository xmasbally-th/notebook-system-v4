import assert from 'node:assert/strict';
import { loadFixture, requestApp, signIn, appOrigin } from './local-fixture.mjs';

const [fixturePath] = process.argv.slice(2);
if (!fixturePath) throw new Error('Usage: node scripts/integration/local-smoke.mjs <local-fixture.json>');
const fixture = loadFixture(fixturePath);
const [member, staff, admin] = await Promise.all(['user', 'staff', 'admin'].map(role => signIn(fixture, role)));

async function page(path, cookie, marker) {
    const response = await requestApp(path, { cookie, headers: { accept: 'text/html' } });
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/, path);
    assert.match(response.headers.get('permissions-policy') ?? '', /camera=\(self\)/);
    const body = await response.text();
    const redirect = /NEXT_REDIRECT;|id="__next-page-redirect"/.test(body);
    assert.equal(redirect, false, `${path} returned a streamed redirect`);
    assert.equal(body.includes('NEXT_HTTP_ERROR_FALLBACK;404'), false, `${path} rendered a not-found boundary`);
    if (marker) assert.ok(body.includes(marker), `${path} did not render the expected fixture content`);
    console.log(`PASS ${path} (200, HTML)`);
    return body;
}

async function redirects(path, destination, cookie) {
    const response = await requestApp(path, { cookie });
    assert.equal(response.status, 307, path);
    const location = response.headers.get('location');
    assert.ok(location, `${path} has no Location header`);
    assert.equal(new URL(location, appOrigin).pathname, destination, path);
    console.log(`PASS ${path} (307 to ${destination})`);
}

const home = await page('/', undefined, 'ระบบยืม');
await page('/login', undefined, 'เข้าสู่ระบบ');
await page('/equipment', member, 'รายการอุปกรณ์');
await page(`/equipment/${fixture.equipmentId}`, member, 'Bench Notebook 1');
await page('/staff', staff, 'availableCount');
await page('/admin', admin, 'equipmentAvailable');
await page('/staff/reservations', staff);
await page('/staff/returns', staff);
await page('/admin/reservations', admin);
await page('/admin/loans', admin);
await page('/admin/special-loans', admin);
await redirects('/admin/loans', '/login');
await redirects('/staff/returns', '/login');
await redirects('/staff/returns', '/', member);
await redirects('/admin/loans', '/staff', staff);
await redirects('/auth/callback', '/auth/auth-code-error');

const assetPath = home.match(/(?:href|src)="(\/_next\/static\/[^"?]+)(?:\?[^"]*)?"/)?.[1];
assert.ok(assetPath, 'The homepage must reference a hashed Next asset');
const asset = await requestApp(assetPath);
assert.equal(asset.status, 200);
assert.match(asset.headers.get('cache-control') ?? '', /max-age=31536000.*immutable/);
assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
console.log('PASS hashed Next asset (200, immutable cache, nosniff)');

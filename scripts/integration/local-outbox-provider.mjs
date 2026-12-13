import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { fixtureOrigin, loadFixture, requestApp } from './local-fixture.mjs';

const [fixturePath, metadataPath] = process.argv.slice(2);
const fixture = loadFixture(fixturePath);
const { API_URL, SERVICE_ROLE_KEY } = JSON.parse(readFileSync(metadataPath, 'utf8'));
assert.equal(API_URL, fixtureOrigin);
assert.ok(SERVICE_ROLE_KEY, 'Local service key required');

const secret = process.env.NOTIFICATION_OUTBOX_SECRET;
assert.ok(secret, 'Local dispatcher secret required');

const db = createClient(fixtureOrigin, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
});
async function checked(query, message) {
    const { data, error, count } = await query;
    assert.ok(!error, message + (error?.code ? ' [' + error.code + ']' : ''));
    return { data, count };
}

const { count: pending } = await checked(
    db.from('notification_deliveries').select('id', { count: 'exact', head: true })
        .is('completed_at', null).is('dead_at', null),
    'Read pending local deliveries',
);
assert.equal(pending, 0, 'Run the provider check with an empty local queue');

const { data: original } = await checked(
    db.from('system_config').select('notification_settings,discord_notifications_enabled,discord_webhook_url,welpru_notifications_enabled')
        .eq('id', 1).single(),
    'Read local provider settings',
);
assert.ok(!original.discord_webhook_url && !original.welpru_notifications_enabled, 'Use blank synthetic provider settings');

let posts = 0;
const requests = [];
const server = createServer((request, response) => {
    requests.push([request.method, request.url]);
    if (request.url !== '/synthetic-discord' || request.method !== 'POST') {
        response.writeHead(404).end();
        return;
    }
    request.resume();
    request.once('end', () => {
        posts++;
        response.writeHead(posts === 1 ? 503 : 204).end();
    });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

async function drain() {
    const response = await requestApp('/api/internal/notification-outbox', {
        method: 'POST', headers: { authorization: 'Bearer ' + secret },
    });
    assert.equal(response.status, 200, 'Outbox dispatcher should run');
    return response.json();
}

async function triggerSchedule(expected) {
    const cron = process.env.CRON_SECRET;
    assert.ok(cron && cron !== secret, 'Set a separate local CRON_SECRET');
    const response = await requestApp('/api/cron/notification-outbox', { headers: { authorization: 'Bearer ' + cron } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).completed, expected);
}

const events = [];
async function enqueueReturn() {
    const equipmentId = randomUUID();
    const loanId = randomUUID();
    await checked(db.from('equipment').insert({
        id: equipmentId, equipment_number: 'LOCAL-OUTBOX-' + equipmentId.slice(0, 8),
        name: 'Synthetic outbox item', status: 'ready',
    }), 'Create synthetic equipment');
    await checked(db.from('loanRequests').insert({
        id: loanId, equipment_id: equipmentId, user_id: fixture.users.user.id,
        start_date: new Date(Date.now() - 3600000).toISOString(),
        end_date: new Date(Date.now() + 3600000).toISOString(),
        status: 'approved',
    }), 'Create synthetic active loan');

    const { data: result } = await checked(db.rpc('return_loan_atomic', {
        p_loan_id: loanId, p_equipment_id: equipmentId, p_condition: 'good',
        p_notes: null, p_actor_id: fixture.users.staff.id, p_source: 'staff',
    }).single(), 'Commit return and enqueue delivery');
    assert.equal(result.applied, true);

    const { data: event } = await checked(
        db.from('notification_events').select('id').eq('target_id', loanId).single(),
        'Read synthetic delivery event',
    );
    events.push(event.id);
    return event.id;
}

try {
    const fixtureWebhook = 'http://127.0.0.1:' + server.address().port + '/synthetic-discord';
    const { data: setup } = await checked(db.from('system_config').update({
        discord_webhook_url: fixtureWebhook,
        discord_notifications_enabled: true,
        notification_settings: {
            ...original.notification_settings,
            loan_returned: { discord: true, welpru: false, admin_welpru: false },
        },
    }).eq('id', 1).select('discord_webhook_url,discord_notifications_enabled').single(), 'Set the loopback webhook');
    assert.equal(setup.discord_webhook_url, fixtureWebhook);
    assert.equal(setup.discord_notifications_enabled, true);

    const eventId = await enqueueReturn();
    const first = await drain();
    assert.equal(first.claimed, 1);
    assert.equal(first.retried, 1);
    assert.deepEqual(requests, [['POST', '/synthetic-discord']]);
    assert.equal(posts, 1);

    const waiting = await drain();
    assert.equal(waiting.claimed, 0, 'Retry waits for backoff');
    assert.equal(posts, 1);

    await checked(db.from('notification_deliveries').update({
        available_at: new Date(Date.now() - 1000).toISOString(),
    }).eq('event_id', eventId), 'Advance only the synthetic retry');

    await triggerSchedule(1);
    const { data: delivered } = await checked(db.from('notification_deliveries')
        .select('completed_at,attempts,dead_at').eq('event_id', eventId).single(), 'Read delivered webhook state');
    assert.ok(delivered.completed_at);
    assert.equal(delivered.attempts, 2);
    assert.equal(delivered.dead_at, null);
    assert.equal(posts, 2);
    assert.equal((await drain()).claimed, 0, 'Completed job must not be claimed again');
    assert.equal(posts, 2);

    // A backlog larger than two batches must finish in one scheduled request.
    const batch = [];
    for (let i = 0; i < 12; i++) batch.push(await enqueueReturn());
    await triggerSchedule(batch.length);
    const { data: rows } = await checked(db.from('notification_deliveries')
        .select('completed_at,attempts,dead_at').in('event_id', batch), 'Read backlog delivery state');
    assert.equal(rows.length, batch.length);
    assert.ok(rows.every(row => row.completed_at && row.attempts === 1 && !row.dead_at));
    assert.equal((await drain()).claimed, 0);
    assert.equal(posts, 2 + batch.length);
    console.log('Local provider integration passed. Retry, backoff and 12 queued returns verified.');
} finally {
    server.close();
    await checked(db.from('system_config').update(original).eq('id', 1), 'Restore synthetic provider settings');
    if (events.length) {
        await checked(db.from('notification_deliveries').update({
            dead_at: new Date().toISOString(), lease_token: null, lease_until: null,
        }).in('event_id', events).is('completed_at', null).is('dead_at', null), 'Discard only an unfinished synthetic delivery');
    }
}

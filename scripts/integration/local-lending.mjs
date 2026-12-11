import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { fixtureOrigin, loadFixture, requestWorker, signIn, uuidPattern, workerOrigin } from './local-fixture.mjs';

const [fixturePath, metadataPath, ...flags] = process.argv.slice(2);
if (!fixturePath || !metadataPath || flags.some(flag => !['--outbox', '--special', '--state-transitions', '--counter', '--retirement', '--admin-stale'].includes(flag))) {
    throw new Error('Usage: node scripts/integration/local-lending.mjs <local-fixture.json> <local-status.json> [--outbox] [--special] [--state-transitions] [--counter] [--retirement] [--admin-stale]');
}

const fixture = loadFixture(fixturePath);
const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
assert.ok(metadata.API_URL === fixtureOrigin && metadata.SERVICE_ROLE_KEY,
    'Use the status JSON for the dedicated local Supabase fixture');
const manifestPath = process.env.NOTEBOOK_LOCAL_ACTION_MANIFEST ??
    new URL('../../.next/server/server-reference-manifest.json', import.meta.url);
const { node: actions } = JSON.parse(readFileSync(manifestPath, 'utf8'));
const expectsOutbox = flags.includes('--outbox');
const eventIds = [];
const dispatcherPath = '/api/internal/notification-outbox';
let dispatcherSecret;
if (expectsOutbox) {
    const vars = parseEnv(readFileSync(new URL('../../.dev.vars', import.meta.url), 'utf8'));
    assert.ok(vars.NEXT_PUBLIC_SUPABASE_URL === fixtureOrigin && vars.NEXT_PUBLIC_APP_URL === workerOrigin,
        'Only use the local Worker fixture bindings');
    assert.ok(vars.NOTIFICATION_OUTBOX_SECRET, 'Configure a local NOTIFICATION_OUTBOX_SECRET in .dev.vars');
    dispatcherSecret = vars.NOTIFICATION_OUTBOX_SECRET;
}

async function rest(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(fixtureOrigin + '/rest/v1/' + path, {
        method,
        headers: {
            apikey: metadata.SERVICE_ROLE_KEY,
            authorization: `Bearer ${metadata.SERVICE_ROLE_KEY}`,
            'content-type': 'application/json',
            prefer: 'return=representation',
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(`Local fixture request failed for ${path.split('?')[0]} (${response.status}, ${error.code ?? 'no code'})`);
    }
    return response.json();
}

function actionId(path, name) {
    const route = path.replace(/\/admin\/equipment\/[\da-f-]{36}$/i, '/admin/equipment/[id]');
    const key = `app${route}/page`;
    const matching = Object.entries(actions)
        .filter(([, action]) => action.exportedName === name && Object.hasOwn(action.workers, key));
    assert.equal(matching.length, 1, `Expected one compiled ${name} action for ${path}`);
    return matching[0][0];
}

async function invoke(path, name, cookie, args, expectSuccess = true) {
    const response = await requestWorker(path, {
        cookie,
        method: 'POST',
        headers: {
            accept: 'text/x-component',
            'content-type': 'text/plain;charset=UTF-8',
            'next-action': actionId(path, name),
            origin: workerOrigin,
        },
        body: JSON.stringify(args),
    });
    assert.equal(response.status, 200, `${name} via ${path}`);
    assert.match(response.headers.get('content-type') ?? '', /^text\/x-component/, name);
    const records = new Map();
    for (const line of (await response.text()).split('\n')) {
        const row = /^([0-9a-f]+):(\{.*\})$/i.exec(line);
        if (row) records.set(row[1], JSON.parse(row[2]));
    }
    const resultId = /^\$@([0-9a-f]+)$/i.exec(records.get('0')?.a)?.[1];
    const result = records.get(resultId);
    assert.ok(result, `${name} via ${path} did not return an action result`);
    if (expectSuccess !== 'either') {
        assert.equal(result.success === true, expectSuccess, `Unexpected result from ${name} via ${path}`);
    }
    return result;
}

async function seedEquipment(label, equipmentTypeId) {
    const equipmentId = randomUUID();
    await rest('equipment', {
        id: equipmentId,
        equipment_number: 'BENCH-HTTP-' + equipmentId.slice(0, 8),
        name: `Bench HTTP equipment for ${label}`,
        status: 'ready',
        equipment_type_id: equipmentTypeId,
    });
    return equipmentId;
}

async function seedReservation(role) {
    const equipmentId = await seedEquipment(role);
    const reservationId = randomUUID();
    await rest('reservations', {
        id: reservationId,
        equipment_id: equipmentId,
        user_id: fixture.users.user.id,
        start_date: new Date(Date.now() - 3600000).toISOString(),
        end_date: new Date(Date.now() + 3600000).toISOString(),
        status: 'approved',
        pickup_time: '09:00',
        return_time: '17:00',
    });
    return { equipmentId, reservationId };
}

async function seedPendingLoan(borrowerId = fixture.users.user.id) {
    const equipmentId = await seedEquipment('loan status guard');
    const loanId = randomUUID();
    await rest('loanRequests', {
        id: loanId,
        equipment_id: equipmentId,
        user_id: borrowerId,
        status: 'pending',
        start_date: new Date(Date.now() - 3600000).toISOString(),
        end_date: new Date(Date.now() + 3600000).toISOString(),
    });
    return loanId;
}

async function checkAudit(targetId, targetType, actionType, role) {
    const rows = await rest(`staff_activity_log?select=staff_id&target_id=eq.${targetId}&target_type=eq.${targetType}&action_type=eq.${actionType}`);
    assert.deepEqual(rows, [{ staff_id: fixture.users[role].id }], `Expected one ${actionType} staff activity`);
}

async function checkEvent(targetId, eventKey, role) {
    if (!expectsOutbox) return;
    const rows = await rest(`notification_events?select=id,actor_id,source&target_id=eq.${targetId}&event_key=eq.${eventKey}`);
    assert.equal(rows.length, 1, `Expected one persisted ${eventKey} event after retry`);
    assert.equal(rows[0].actor_id, fixture.users[role].id, eventKey);
    assert.equal(rows[0].source, eventKey === 'reservation_converted' ? 'staff' : role, eventKey);
    const deliveries = await rest(`notification_deliveries?select=channel,recipient&event_id=eq.${rows[0].id}`);
    assert.ok(deliveries.length > 0, `${eventKey} is missing dispatch work`);
    const destinations = new Set(deliveries.map(({ channel, recipient }) => JSON.stringify([channel, recipient])));
    assert.equal(destinations.size, deliveries.length, `${eventKey} has duplicate delivery work`);
    eventIds.push(rows[0].id);
}

const [config] = await rest('system_config?select=*&id=eq.1');
assert.equal(config?.discord_notifications_enabled, false, 'Disable Discord on the dedicated fixture before mutation tests');
assert.equal(config?.welpru_notifications_enabled, false, 'Disable Welpru on the dedicated fixture before mutation tests');
const activeProviderConfig = Object.entries(config).some(([name, value]) =>
    (name.startsWith('discord_webhook_') || name === 'welpru_api_key') && Boolean(value));
assert.equal(activeProviderConfig, false, 'Clear provider credentials on the dedicated fixture before mutation tests');

for (const role of ['staff', 'admin']) {
    const cookie = await signIn(fixture, role);
    const { equipmentId, reservationId } = await seedReservation(role);
    const pickupPath = `/${role}/reservations`;
    const pickup = await invoke(pickupPath, 'convertReservationToLoanAction', cookie, [reservationId]);
    assert.ok(uuidPattern.test(pickup.loanId), `${role} pickup did not return a loan ID`);
    const retry = await invoke(pickupPath, 'convertReservationToLoanAction', cookie, [reservationId]);
    assert.equal(retry.loanId, pickup.loanId, `${role} pickup retry changed the linked loan`);
    const [reservation] = await rest('reservations?select=status,loan_id&id=eq.' + reservationId);
    assert.deepEqual(reservation, { status: 'completed', loan_id: pickup.loanId });
    const linkedLoans = await rest('loanRequests?select=id,status&equipment_id=eq.' + equipmentId);
    assert.deepEqual(linkedLoans, [{ id: pickup.loanId, status: 'approved' }]);
    const [borrowed] = await rest('equipment?select=status&id=eq.' + equipmentId);
    assert.equal(borrowed.status, 'borrowed');
    await checkAudit(reservationId, 'reservation', 'convert_to_loan', role);
    await checkEvent(reservationId, 'reservation_converted', role);
    console.log(`PASS ${role} reservation pickup and retry (one linked loan, one activity${expectsOutbox ? ', one outbox event' : ''})`);

    const condition = role === 'staff' ? 'damaged' : 'good';
    const notes = 'Synthetic local HTTP integration';
    const path = role === 'staff' ? '/staff/returns' : '/admin/loans';
    const name = role === 'staff' ? 'returnLoan' : 'processReturn';
    const args = role === 'staff'
        ? [{ loanId: pickup.loanId, equipmentId, condition, notes }]
        : [pickup.loanId, equipmentId, condition, notes];
    await invoke(path, name, cookie, args);
    const otherCondition = condition === 'good' ? 'damaged' : 'good';
    const retryArgs = role === 'staff' ? [{ ...args[0], condition: otherCondition }] : [pickup.loanId, equipmentId, otherCondition, notes];
    const returnRetry = await invoke(path, name, cookie, retryArgs);
    assert.equal(returnRetry.condition, condition, 'Return retry must show the originally recorded condition');
    const [returned] = await rest('loanRequests?select=status,return_condition&id=eq.' + pickup.loanId);
    assert.deepEqual(returned, { status: 'returned', return_condition: condition });
    const [equipment] = await rest('equipment?select=status&id=eq.' + equipmentId);
    assert.equal(equipment.status, condition === 'damaged' ? 'maintenance' : 'ready');
    await checkAudit(pickup.loanId, 'loan', 'mark_returned', role);
    await checkEvent(pickup.loanId, 'loan_returned', role);
    if (role === 'staff' && flags.includes('--state-transitions')) {
        await invoke('/staff/overdue', 'notifyOverdueLoan', cookie, [pickup.loanId], false);
        const notices = await rest('notifications?select=id&type=eq.loan_overdue&related_entity_id=eq.' + pickup.loanId);
        assert.deepEqual(notices, [], 'A stale reminder must not notify a borrower after return');
    }
    console.log(`PASS ${role} ${condition} return and retry (equipment status, one activity${expectsOutbox ? ', one outbox event' : ''})`);
}

if (flags.includes('--state-transitions')) {
    const [config] = await rest('system_config?select=*&id=eq.1');
    assert.ok(config && !config.welpru_notifications_enabled && Object.entries(config)
        .filter(([key]) => key.startsWith('discord_webhook')).every(([, value]) => !value),
        'State-transition fixtures must keep live providers disabled');
    const actors = ['staff', 'admin'];
    const [staff, admin] = await Promise.all(actors.map(role => signIn(fixture, role)));
    const overdueLoan = await seedPendingLoan();
    await rest('loanRequests?id=eq.' + overdueLoan, {
        status: 'approved', start_date: new Date(Date.now() - 4 * 86400000).toISOString(),
        end_date: new Date(Date.now() - 2 * 86400000).toISOString(), return_time: '17:00',
    }, 'PATCH');
    await invoke('/staff/overdue', 'notifyOverdueLoan', staff, [overdueLoan]);
    const manualNotices = await rest('notifications?select=user_id&type=eq.loan_overdue&related_entity_id=eq.' + overdueLoan);
    assert.deepEqual(manualNotices, [{ user_id: fixture.users.user.id }]);
    assert.ok((await rest('loanRequests?select=last_reminder_at&id=eq.' + overdueLoan))[0].last_reminder_at);
    console.log('PASS staff reminder records the notice on an overdue loan and rejects a returned loan');
    const { reservationId } = await seedReservation('ready race');
    const ready = await Promise.all([staff, admin].map(cookie => invoke(
        '/staff/reservations', 'markReadyReservationAction', cookie, [reservationId], 'either',
    )));
    assert.equal(ready.filter(result => result.success).length, 1, 'Only one ready action may transition and notify');
    assert.deepEqual(await rest(`reservations?select=status&id=eq.${reservationId}`), [{ status: 'ready' }]);
    await checkAudit(reservationId, 'reservation', 'mark_ready', actors[ready.findIndex(result => result.success)]);
    await invoke('/staff/reservations', 'rejectReservationAction', staff,
        [reservationId, 'Synthetic stale rejection from previous queue view'], false);
    assert.deepEqual(await rest(`reservations?select=status&id=eq.${reservationId}`), [{ status: 'ready' }]);
    console.log('PASS simultaneous ready requests record one transition and activity; stale rejection preserves ready');

    const loanId = await seedPendingLoan();
    const results = await Promise.all([
        invoke('/staff/loans', 'approveLoan', staff, [loanId], 'either'),
        invoke('/staff/loans', 'rejectLoan', admin, [loanId, 'Synthetic concurrent rejection'], 'either'),
    ]);
    assert.equal(results.filter(result => result.success).length, 1, 'Competing decisions must apply once');
    const approved = results[0].success === true;
    const status = approved ? 'approved' : 'rejected';
    assert.deepEqual(await rest(`loanRequests?select=status&id=eq.${loanId}`), [{ status }]);
    await checkAudit(loanId, 'loan', approved ? 'approve_loan' : 'reject_loan', approved ? 'staff' : 'admin');
    console.log('PASS simultaneous approval and rejection record one loan decision and activity');

    const staffRejectId = await seedPendingLoan();
    const staffReason = 'Synthetic staff rejection for audit validation';
    await invoke('/staff/loans', 'rejectLoan', staff, [staffRejectId, staffReason]);
    assert.deepEqual(await rest(`loanRequests?select=status,rejection_reason&id=eq.${staffRejectId}`),
        [{ status: 'rejected', rejection_reason: staffReason }]);
    const staffAudit = await rest(`staff_activity_log?select=staff_id,staff_role&target_id=eq.${staffRejectId}&target_type=eq.loan&action_type=eq.reject_loan`);
    assert.deepEqual(staffAudit, [{ staff_id: fixture.users.staff.id, staff_role: 'staff' }]);
    console.log('PASS staff rejection preserves reason and verified actor role');

    const pendingId = await seedPendingLoan();
    const batch = await invoke('/admin/loans', 'rejectLoanRequests', admin, [[loanId, pendingId]]);
    assert.equal(batch.count, 1, 'Bulk count should be the number of pending loans that changed');
    assert.deepEqual(batch.updatedIds, [pendingId], 'Bulk result must identify the rows changed');
    assert.deepEqual(await rest(`loanRequests?select=status&id=eq.${loanId}`), [{ status }]);
    assert.deepEqual(await rest(`loanRequests?select=status&id=eq.${pendingId}`), [{ status: 'rejected' }]);
    console.log('PASS bulk rejection filters stale rows and reports the actual number changed');

    const pendingBorrower = fixture.users.pending;
    if (pendingBorrower) {
        assert.ok(uuidPattern.test(pendingBorrower.id) && pendingBorrower.email.endsWith('@example.test'));
        const profilePath = `profiles?select=status&id=eq.${pendingBorrower.id}`;
        assert.deepEqual(await rest(profilePath), [{ status: 'pending' }]);
        let legacyLoanId;
        try {
            await rest(profilePath, { status: 'approved' }, 'PATCH');
            legacyLoanId = await seedPendingLoan(pendingBorrower.id);
        } finally {
            await rest(profilePath, { status: 'pending' }, 'PATCH');
        }
        await invoke('/staff/loans', 'approveLoan', staff, [legacyLoanId], false);
        await invoke('/admin/loans', 'approveLoanRequests', admin, [[legacyLoanId]], false);
        assert.deepEqual(await rest(profilePath), [{ status: 'pending' }]);
        assert.deepEqual(await rest(`loanRequests?select=status&id=eq.${legacyLoanId}`), [{ status: 'pending' }]);
        console.log('PASS loan approval cannot approve a pending borrower account');
    }
}

if (expectsOutbox) {
    for (const [method, headers, status] of [
        ['POST', {}, 401],
        ['POST', { authorization: 'Bearer invalid-local-test-secret' }, 401],
        ['GET', { authorization: `Bearer ${dispatcherSecret}` }, 405],
    ]) {
        const response = await requestWorker(dispatcherPath, { method, headers });
        assert.equal(response.status, status, `Outbox dispatcher ${method}`);
    }
    console.log('PASS notification outbox rejects missing/wrong secret and GET');
    const deliveryPath = `notification_deliveries?select=attempts,completed_at,dead_at,lease_token&event_id=in.(${eventIds.join(',')})`;
    const queued = await rest(deliveryPath);
    assert.equal(queued.every(row => row.attempts === 0 && !row.completed_at && !row.dead_at && !row.lease_token), true,
        'New fixture delivery state changed before authorized dispatch');
    let settled = false;
    for (let batch = 0; batch < 10; batch++) {
        const response = await requestWorker(dispatcherPath, {
            method: 'POST',
            headers: { authorization: `Bearer ${dispatcherSecret}` },
        });
        assert.equal(response.status, 200, 'Authorized local outbox dispatch');
        const result = await response.json();
        assert.equal(result.unsettled, 0, 'Authorized dispatch left an unsettled lease');
        const deliveries = await rest(deliveryPath);
        settled = deliveries.length === queued.length &&
            deliveries.every(row => row.completed_at && !row.dead_at && !row.lease_token && row.attempts === 1);
        if (settled || !result.claimed) break;
    }
    assert.equal(settled, true, 'Fixture deliveries must complete once with providers disabled');
    console.log(`PASS authorized outbox dispatcher settled ${queued.length} disabled-provider deliveries without a live send`);
}

if (flags.includes('--admin-stale')) {
    const [admin, staff] = await Promise.all(['admin', 'staff'].map(role => signIn(fixture, role)));
    const { reservationId, equipmentId } = await seedReservation('admin stale');
    const [seen] = await rest('reservations?select=status,updated_at&id=eq.' + reservationId);
    const snapshot = { reservationId, expectedStatus: seen.status, expectedUpdatedAt: seen.updated_at };
    const pickup = await invoke('/staff/reservations', 'convertReservationToLoanAction', staff, [reservationId]);
    for (const [name, data] of [
        ['adminUpdateReservationAction', { ...snapshot, rejectionReason: 'stale' }],
        ['adminForceCancelReservationAction', snapshot],
        ['adminDeleteReservationAction', snapshot],
    ]) {
        const result = await invoke('/admin/reservations', name, admin, [data], false);
        assert.equal(result.stale, true, name + ' must report a stale snapshot');
    }
    assert.deepEqual(await rest('reservations?select=status,loan_id&id=eq.' + reservationId),
        [{ status: 'completed', loan_id: pickup.loanId }]);
    assert.deepEqual(await rest('equipment?select=status&id=eq.' + equipmentId), [{ status: 'borrowed' }]);
    const unwanted = await rest('staff_activity_log?select=id&target_id=eq.' + reservationId +
        '&action_type=in.(edit_reservation,cancel_reservation,soft_delete_data)');
    assert.deepEqual(unwanted, []);
    console.log('PASS stale Admin edit, cancel and delete preserve completed pickup and equipment');
}

if (flags.includes('--retirement')) {
    const [admin, staff] = await Promise.all(['admin', 'staff'].map(role => signIn(fixture, role)));
    const equipmentId = await seedEquipment('retirement');
    const list = '/admin/equipment';
    const edit = list + '/' + equipmentId;
    const staffPage = await requestWorker(list, { cookie: staff });
    assert.equal(staffPage.status, 307, 'Staff cannot access the Admin equipment page');
    await invoke(list, 'deleteEquipmentAction', admin, [equipmentId]);
    await invoke(list, 'deleteEquipmentAction', admin, [equipmentId]);
    assert.deepEqual(await rest('equipment?select=status,is_active&id=eq.' + equipmentId),
        [{ status: 'retired', is_active: false }]);
    await checkAudit(equipmentId, 'equipment', 'soft_delete_data', 'admin');
    const [item] = await rest('equipment?select=name,equipment_number&id=eq.' + equipmentId);
    await invoke(edit, 'updateEquipmentAction', admin, [equipmentId, {
        ...item, name: 'Synthetic updated metadata', status: 'ready', is_active: true,
    }]);
    assert.deepEqual(await rest('equipment?select=name,status,is_active&id=eq.' + equipmentId),
        [{ name: 'Synthetic updated metadata', status: 'retired', is_active: false }]);
    await invoke(edit, 'updateEquipmentAvailabilityAction', admin, [
        equipmentId, { status: 'ready', isActive: true }, { status: 'maintenance', isActive: true },
    ], false);
    await invoke(edit, 'updateEquipmentAvailabilityAction', admin, [
        equipmentId, { status: 'retired', isActive: false }, { status: 'ready', isActive: true },
    ]);
    assert.deepEqual(await rest('equipment?select=status,is_active&id=eq.' + equipmentId),
        [{ status: 'ready', is_active: true }]);
    console.log('PASS retirement, retry, stale metadata and explicit reactivation through Admin actions');
}

if (flags.includes('--counter')) {
    const cookie = await signIn(fixture, 'staff');
    for (const [path, borrowerType] of [['/staff/counter', 'internal'], ['/staff', 'external']]) {
        const equipmentId = await seedEquipment('counter ' + borrowerType);
        const input = {
            requestId: randomUUID(), equipmentId, borrowerType,
            ...(borrowerType === 'internal' ? { targetUserId: fixture.users.user.id } : { externalBorrowerName: 'Synthetic visitor' }),
            purpose: 'Synthetic counter handoff',
            endDate: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10), returnTime: '17:00',
        };
        const first = await invoke(path, 'createFastCounterLoanAction', cookie, [input]);
        assert.ok(uuidPattern.test(first.loanId) && first.applied === true, 'Expected a new counter loan');
        const retry = await invoke(path, 'createFastCounterLoanAction', cookie, [input]);
        assert.equal(retry.applied, false);
        assert.equal(retry.loanId, first.loanId);
        assert.deepEqual(await rest('loanRequests?select=id,status,approved_by&equipment_id=eq.' + equipmentId),
            [{ id: first.loanId, status: 'approved', approved_by: fixture.users.staff.id }]);
        assert.deepEqual(await rest('equipment?select=status&id=eq.' + equipmentId), [{ status: 'borrowed' }]);
        await checkAudit(first.loanId, 'loan', 'approve_loan', 'staff');
        console.log('PASS counter ' + borrowerType + ' handoff and retry via ' + path + ' (one loan and one staff activity)');
    }
}

if (flags.includes('--special')) {
    const path = '/admin/special-loans';
    const cookie = await signIn(fixture, 'admin');
    const [type] = await rest('equipment_types?select=id&is_active=eq.true&limit=1');
    assert.ok(uuidPattern.test(type?.id), 'The fixture needs an active equipment type');
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Bangkok', dateStyle: 'short' });

    for (const [name, status, auditType] of [
        ['completeSpecialLoan', 'returned', 'complete_special_loan'],
        ['cancelSpecialLoan', 'cancelled', 'cancel_special_loan'],
    ]) {
        const equipmentId = await seedEquipment(`special ${status}`, type.id);
        const input = {
            requestId: randomUUID(),
            borrowerId: fixture.users.user.id,
            equipmentTypeId: type.id,
            quantity: 1,
            equipmentIds: [equipmentId],
            loanDate: date.format(new Date()),
            returnDate: date.format(new Date(Date.now() + 86400000)),
            purpose: `Synthetic local special loan for ${status}`,
        };
        const created = await invoke(path, 'createSpecialLoan', cookie, [input]);
        assert.ok(uuidPattern.test(created.id), 'Special loan creation did not return an ID');
        const duplicate = await invoke(path, 'createSpecialLoan', cookie, [input]);
        assert.equal(duplicate.id, created.id, 'Special loan retry changed the ID');
        const loanPath = `special_loan_requests?select=borrower_id,equipment_ids,status&id=eq.${created.id}`;
        const equipmentPath = `equipment?select=status&id=eq.${equipmentId}`;
        const expected = { borrower_id: fixture.users.user.id, equipment_ids: [equipmentId] };
        assert.deepEqual(await rest(loanPath), [{ ...expected, status: 'active' }]);
        assert.deepEqual(await rest(equipmentPath), [{ status: 'borrowed' }]);
        await checkAudit(created.id, 'special_loan', 'create_special_loan', 'admin');
        await invoke(path, name, cookie, [created.id]);
        await invoke(path, name, cookie, [created.id]);
        assert.deepEqual(await rest(loanPath), [{ ...expected, status }]);
        assert.deepEqual(await rest(equipmentPath), [{ status: 'ready' }]);
        await checkAudit(created.id, 'special_loan', auditType, 'admin');
        console.log(`PASS admin special loan create, ${status}, and retries (one activity per transition)`);
    }
}

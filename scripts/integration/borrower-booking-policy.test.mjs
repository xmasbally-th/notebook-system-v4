import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'
import { createClient } from '@supabase/supabase-js'

const { getBookingPolicy, validateBookingWindow, getBookingWriteError, readBookingPolicy, readPendingEvaluationCount } =
    await createJiti(import.meta.url).import('../../lib/domain/borrower-booking-policy.ts')

const base = {
    is_loan_system_active: true,
    is_reservation_active: true,
    opening_time: '08:30:00',
    closing_time: '16:30:00',
    break_start_time: '12:00:00',
    break_end_time: '13:00:00',
    closed_days: [0, 6],
    closed_dates: [],
    max_advance_booking_days: 5,
    max_reservations_per_user: 2,
    evaluation_cutoff_date: null,
    loan_limits_by_type: { student: { max_days: 2, max_items: 3, type_limits: { notebook: 1, keyboard: 0 } } },
}
const policy = overrides => getBookingPolicy({ ...base, ...overrides }, 'student')
const utc = value => new Date(value)
const now = utc('2026-11-29T18:15:00Z') // Monday, Nov 30 in Bangkok
const loan = (endDate = '2026-11-30', returnTime = '10:00') => ({ kind: 'loan', endDate, returnTime })
const reservation = (startDate = '2026-12-01', endDate = startDate, pickupTime = '09:00', returnTime = '15:00') =>
    ({ kind: 'reservation', startDate, endDate, pickupTime, returnTime })

test('public booking config rejects missing data and preserves configured and legacy numeric limits', () => {
    assert.equal(getBookingPolicy(null, 'student'), null)
    assert.equal(getBookingPolicy({}, 'student'), null)
    assert.equal(policy({ is_loan_system_active: 'false' }), null)
    assert.equal(policy().maxLoanDays, 2)
    const legacy = policy({ loan_limits_by_type: { student: 4 } })
    assert.equal(legacy.maxLoanDays, 7)
    assert.equal(legacy.maxLoanItems, 4)
    assert.equal(policy({ loan_limits_by_type: { student: 0 } }).maxLoanItems, 0)
    assert.equal(policy({ loan_limits_by_type: { student: { max_items: 0 } } }).maxLoanItems, 0)
})

test('disabled policies reject only the corresponding action', () => {
    assert.match(validateBookingWindow(policy({ is_loan_system_active: false }), loan(), now).error, /ปิด/)
    assert.equal(validateBookingWindow(policy({ is_loan_system_active: false }), reservation(), now).ok, true)
    assert.match(validateBookingWindow(policy({ is_reservation_active: false }), reservation(), now).error, /ปิด/)
    assert.equal(validateBookingWindow(policy({ is_reservation_active: false }), loan(), now).ok, true)
})

test('immediate loan counts from Bangkok today and respects return time and real closing time', () => {
    const result = validateBookingWindow(policy(), { kind: 'loan', endDate: '2026-11-30' }, now)
    assert.equal(result.ok, true)
    assert.equal(result.start.toISOString(), now.toISOString())
    assert.equal(result.end.toISOString(), '2026-11-30T09:30:00.000Z')
    assert.equal(result.returnTime, '16:30:00')
    assert.equal(result.durationDays, 1)
    assert.match(validateBookingWindow(policy(), loan('2026-12-02'), now).error, /ระยะเวลา/)
    assert.match(validateBookingWindow(policy(), loan('2026-11-30', '07:00'), now).error, /ช่วงเวลาทำการ/)
    assert.match(validateBookingWindow(policy(), loan('2026-11-30', '10:00'), utc('2026-11-30T03:30:00Z')).error, /เวลาปัจจุบัน/)
    assert.match(validateBookingWindow(policy({ closed_dates: ['2026-11-30'] }), loan(), now).error, /วันหยุด/)
})

test('reservations use Bangkok dates, inclusive days, holidays, hours and configured breaks', () => {
    assert.match(validateBookingWindow(policy(), reservation('2026-11-30'), now).error, /วันพรุ่งนี้/)
    assert.equal(validateBookingWindow(policy(), reservation('2026-12-01', '2026-12-02'), now).durationDays, 2)
    assert.match(validateBookingWindow(policy(), reservation('2026-12-01', '2026-12-03'), now).error, /ระยะเวลา/)
    assert.match(validateBookingWindow(policy(), reservation('2026-12-04', '2026-12-07'), now).error, /ล่วงหน้า/)
    assert.match(validateBookingWindow(policy(), reservation('2026-12-05'), now).error, /วันหยุด/)
    assert.match(validateBookingWindow(policy({ closed_dates: ['2026-12-01'] }), reservation(), now).error, /วันหยุด/)
    assert.match(validateBookingWindow(policy(), reservation('2026-12-01', '2026-12-01', '08:29'), now).error, /ช่วงเวลาทำการ/)
    assert.match(validateBookingWindow(policy(), reservation('2026-12-01', '2026-12-01', '09:00', '12:00'), now).error, /พัก/)
    assert.equal(validateBookingWindow(policy(), reservation('2026-12-01', '2026-12-01', '13:00', '16:30'), now).ok, true)
})

test('only the expected availability conflict surfaces its message on both booking forms', () => {
    const err = { code: 'PT409', details: 'BOOKING_EQUIPMENT_UNAVAILABLE', message: 'Please choose another item' }
    assert.equal(getBookingWriteError(err), err.message)
    assert.equal(getBookingWriteError({ ...err, code: '42501' }), null)
})

test('the borrower sees the authoritative quota and a retry message for invalid capacity configuration', () => {
    const total = { code: 'PT409', details: 'BOOKING_CAPACITY_LOAN_TOTAL', message: 'คุณมีรายการยืมถึงขีดจำกัดแล้ว (สูงสุด 0 รายการ)' }
    const kind = { code: 'PT409', details: 'BOOKING_CAPACITY_LOAN_TYPE', message: 'คุณยืมอุปกรณ์ประเภทนี้ครบจำนวนที่กำหนดแล้ว (สูงสุด 2 รายการ)' }
    const reservation = { code: 'PT409', details: 'BOOKING_CAPACITY_RESERVATION', message: 'คุณมีรายการจองถึงขีดจำกัดแล้ว (สูงสุด 3 รายการ)' }
    assert.equal(getBookingWriteError(total), total.message)
    assert.equal(getBookingWriteError(kind), kind.message)
    assert.equal(getBookingWriteError(reservation), reservation.message)
    assert.match(getBookingWriteError({ code: 'PT503', details: 'BOOKING_CAPACITY_CONFIG', message: 'invalid' }), /กรุณาลองใหม่/)
    assert.equal(getBookingWriteError({ ...total, code: '42501' }), null)
    assert.equal(getBookingWriteError({ ...total, details: 'OTHER' }), null)
})


test('reads the expected public policy RPC and counts only returned loans without evaluations', async () => {
    const requests = []
    const db = createClient('http://127.0.0.1:9', 'synthetic-fixture-key', {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: async (input, init) => {
            const url = new URL(input)
            requests.push({ url, method: init.method })
            if (url.pathname.endsWith('/get_public_system_config')) {
                return Response.json({ ...base, evaluation_cutoff_date: '2026-11-30' })
            }
            return new Response(null, { headers: { 'Content-Range': '0-1/2' } })
        } },
    })
    const loadedPolicy = await readBookingPolicy(db, 'student')
    assert.equal(loadedPolicy.maxLoanItems, 3)
    assert.equal(await readPendingEvaluationCount(db, 'borrower-fixture', loadedPolicy), 2)
    assert.equal(requests[0].url.pathname, '/rest/v1/rpc/get_public_system_config')
    const count = requests[1]
    assert.equal(count.method, 'HEAD')
    assert.equal(count.url.searchParams.get('select'), 'id,evaluations()')
    assert.equal(count.url.searchParams.get('evaluations'), 'is.null')
    assert.equal(count.url.searchParams.get('user_id'), 'eq.borrower-fixture')
    assert.equal(count.url.searchParams.get('status'), 'eq.returned')
    assert.equal(count.url.searchParams.get('updated_at'), 'gte.2026-11-30T00:00:00+07:00')
})

test('policy and evaluation transport failures remain unavailable instead of permitting a booking', async () => {
    const db = createClient('http://127.0.0.1:9', 'synthetic-fixture-key', {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: async () => new Response(null, { status: 503 }) },
    })
    assert.equal(await readBookingPolicy(db, 'student'), null)
    assert.equal(await readPendingEvaluationCount(db, 'borrower-fixture', policy()), null)
})

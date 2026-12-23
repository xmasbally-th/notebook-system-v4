import { z } from 'zod'
import { getBangkokDateStr } from './loan-deadline'
import type { createClient } from '@/lib/supabase/server'

type BookingClient = Awaited<ReturnType<typeof createClient>>

const timePattern = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?$/
const dayPattern = /^\d{4}-\d{2}-\d{2}$/
const dayMs = 86_400_000

function calendarDay(value: string) {
    const date = value.split('T')[0]
    if (!dayPattern.test(date)) return null
    const midnight = new Date(`${date}T00:00:00Z`)
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return null
    return { date, midnight }
}

const configTime = z.string().regex(timePattern).nullable()
const configDay = z.string().regex(dayPattern).refine(value => calendarDay(value) !== null)
const positiveInt = z.number().int().positive()
const nonnegativeInt = z.number().int().nonnegative()
const limit = z.union([nonnegativeInt, z.object({
    max_days: positiveInt.nullish(),
    max_items: nonnegativeInt.nullish(),
    type_limits: z.record(z.string(), nonnegativeInt).nullish(),
})]).nullable()

const bookingConfigSchema = z.object({
    is_loan_system_active: z.boolean(),
    is_reservation_active: z.boolean(),
    opening_time: configTime,
    closing_time: configTime,
    break_start_time: configTime,
    break_end_time: configTime,
    closed_days: z.array(z.number().int().min(0).max(6)).nullable(),
    closed_dates: z.array(configDay).nullable(),
    max_advance_booking_days: nonnegativeInt.nullable(),
    max_reservations_per_user: nonnegativeInt.nullable(),
    evaluation_cutoff_date: configDay.nullable(),
    loan_limits_by_type: z.record(z.string(), limit).nullable(),
})

function normalizedTime(value: string) {
    return value.length === 5 ? `${value}:00` : value
}

export function getBookingPolicy(data: unknown, userType: string) {
    const parsed = bookingConfigSchema.safeParse(data)
    if (!parsed.success) return null
    const config = parsed.data
    const openingTime = normalizedTime(config.opening_time ?? '08:30')
    const closingTime = normalizedTime(config.closing_time ?? '16:30')
    const breakStart = config.break_start_time ? normalizedTime(config.break_start_time) : null
    const breakEnd = config.break_end_time ? normalizedTime(config.break_end_time) : null
    if (openingTime >= closingTime || (breakStart && breakEnd &&
        (breakStart >= breakEnd || breakStart < openingTime || breakEnd > closingTime))) return null

    const limit = config.loan_limits_by_type?.[userType]
    return {
        loanActive: config.is_loan_system_active,
        reservationActive: config.is_reservation_active,
        openingTime, closingTime, breakStart, breakEnd,
        closedDays: config.closed_days ?? [0, 6],
        closedDates: config.closed_dates ?? [],
        maxAdvanceDays: config.max_advance_booking_days ?? 30,
        maxReservations: config.max_reservations_per_user ?? 3,
        maxLoanDays: typeof limit === 'number' ? 7 : limit?.max_days ?? 7,
        maxLoanItems: typeof limit === 'number' ? limit : limit?.max_items ?? 1,
        typeLimits: typeof limit === 'number' ? {} : limit?.type_limits ?? {},
        evaluationCutoff: config.evaluation_cutoff_date,
    }
}

type BookingPolicy = NonNullable<ReturnType<typeof getBookingPolicy>>
type BookingWindowInput = {
    endDate: string
    returnTime?: string | null
} & ({ kind: 'loan' } | { kind: 'reservation'; startDate: string; pickupTime?: string | null })

const denied = (error: string) => ({ ok: false, error } as const)

export function validateBookingWindow(policy: BookingPolicy, input: BookingWindowInput, now = new Date()) {
    const reserving = input.kind === 'reservation'
    if (reserving && !policy.reservationActive) return denied('ระบบจองล่วงหน้าปิดให้บริการชั่วคราว')
    if (!reserving && !policy.loanActive) return denied('ระบบยืม-คืนปิดให้บริการชั่วคราว')

    const today = calendarDay(getBangkokDateStr(now))!
    const startDay = reserving ? calendarDay(input.startDate) : today
    const endDay = calendarDay(input.endDate)
    if (!startDay || !endDay) return denied('รูปแบบวันที่ไม่ถูกต้อง')

    const daysUntilPickup = (startDay.midnight.getTime() - today.midnight.getTime()) / dayMs
    const daysUntilReturn = (endDay.midnight.getTime() - today.midnight.getTime()) / dayMs
    if (reserving && daysUntilPickup < 1) return denied('การจองล่วงหน้าต้องเริ่มตั้งแต่วันพรุ่งนี้เป็นต้นไป')
    if (reserving && Math.max(daysUntilPickup, daysUntilReturn) > policy.maxAdvanceDays) {
        return denied(`จองล่วงหน้าได้ไม่เกิน ${policy.maxAdvanceDays} วัน`)
    }

    const pickupTime = reserving ? normalizedTime(input.pickupTime ?? policy.openingTime) : null
    const returnTime = normalizedTime(input.returnTime ?? policy.closingTime)
    if (!timePattern.test(returnTime) || (pickupTime && !timePattern.test(pickupTime))) {
        return denied('รูปแบบเวลาไม่ถูกต้อง')
    }
    const start = pickupTime ? new Date(`${startDay.date}T${pickupTime}+07:00`) : now
    const end = new Date(`${endDay.date}T${returnTime}+07:00`)
    if (end.getTime() <= start.getTime()) return denied(reserving
        ? 'วันและเวลาที่คืนต้องอยู่หลังวันและเวลาที่รับอุปกรณ์'
        : 'เวลาที่คืนต้องอยู่หลังเวลาปัจจุบัน')

    const durationDays = daysUntilReturn - daysUntilPickup + 1
    if (durationDays > policy.maxLoanDays) {
        return denied(`ระยะเวลายืมเกินกำหนดสูงสุด (สูงสุด ${policy.maxLoanDays} วัน)`)
    }
    const isClosed = ({ date, midnight }: typeof today) => policy.closedDates.includes(date)
        || (reserving && policy.closedDays.includes(midnight.getUTCDay()))
    if (isClosed(startDay)) return denied(reserving ? 'วันที่รับตรงกับวันหยุดทำการ' : 'วันที่ยืมตรงกับวันหยุดทำการ')
    if (isClosed(endDay)) return denied('วันที่คืนตรงกับวันหยุดทำการ')

    const intervals = [pickupTime, returnTime].filter(time => time !== null)
    const hoursLabel = `${policy.openingTime.slice(0, 5)} - ${policy.closingTime.slice(0, 5)}`
    if (intervals.some(time => time < policy.openingTime || time > policy.closingTime)) {
        return denied(`เวลารับหรือคืนต้องอยู่ในช่วงเวลาทำการ (${hoursLabel})`)
    }
    const { breakStart, breakEnd } = policy
    if (reserving && breakStart && breakEnd && intervals.some(time => time >= breakStart && time < breakEnd)) {
        return denied(`เวลารับหรือคืนต้องไม่ตรงกับช่วงพัก (${breakStart.slice(0, 5)} - ${breakEnd.slice(0, 5)})`)
    }
    return { ok: true, start, end, startDate: startDay.date, endDate: endDay.date, pickupTime, returnTime, durationDays } as const
}

export function getBookingWriteError(error: { code: string; details: string | null; message: string }) {
    if (error.code === 'PT503' && error.details === 'BOOKING_CAPACITY_CONFIG') {
        return 'ไม่สามารถตรวจสอบจำนวนสิทธิ์ที่เหลือได้ กรุณาลองใหม่'
    }
    if (error.code !== 'PT409') return null

    switch (error.details) {
        case 'BOOKING_EQUIPMENT_UNAVAILABLE':
        case 'BOOKING_CAPACITY_LOAN_TOTAL':
        case 'BOOKING_CAPACITY_LOAN_TYPE':
        case 'BOOKING_CAPACITY_RESERVATION':
            return error.message
        default:
            return null
    }
}

export async function readBookingPolicy(client: BookingClient, userType: string) {
    const { data, error } = await client.rpc('get_public_system_config')
    return error ? null : getBookingPolicy(data, userType)
}

export async function readPendingEvaluationCount(client: BookingClient, userId: string, policy: BookingPolicy) {
    const cutoff = `${policy.evaluationCutoff ?? getBangkokDateStr(new Date())}T00:00:00+07:00`
    const { error, count } = await client.from('loanRequests')
        .select('id,evaluations()', { count: 'exact', head: true })
        .eq('user_id', userId).eq('status', 'returned').gte('updated_at', cutoff)
        .is('evaluations', null)
    return error ? null : count
}

export async function checkBookingWindowAndEvaluation(client: BookingClient, borrower: {
    id: string; user_type: string
}, input: BookingWindowInput) {
    const action = input.kind === 'loan' ? 'ยืม' : 'จอง'
    const policy = await readBookingPolicy(client, borrower.user_type)
    if (!policy) return denied(`ไม่สามารถตรวจสอบการตั้งค่าการ${action}ได้ กรุณาลองใหม่`)
    const window = validateBookingWindow(policy, input)
    if (!window.ok) return window

    const count = await readPendingEvaluationCount(client, borrower.id, policy)
    if (count === null) return denied('ไม่สามารถตรวจสอบแบบประเมินได้ กรุณาลองใหม่')
    if (count > 0) return denied(`คุณมีรายการยืมอุปกรณ์ที่ส่งคืนแล้วแต่ยังไม่ได้ทำแบบประเมินความพึงพอใจ (${count} รายการ) กรุณาทำแบบประเมินความพึงพอใจก่อนทำการ${action}ใหม่`)
    return window
}

/**
 * lib/cron/dailyAutomation.ts
 * Core Daily Automation & Smart Cron Engine
 *
 * Scheduled to run daily at 08:30 น. (UTC+7 / 01:30 UTC)
 * Can also be triggered manually by Admin from Settings.
 *
 * Responsibilities:
 * 1. Overdue Loan Alerts: Notify borrowers & staff for loans where deadline has passed
 * 2. Due Soon Reminders: Notify borrowers & staff for loans due today or tomorrow
 * 3. Expired Reservation Cleanup: Cancel & mark 'expired' for reservations past scheduled pickup day
 */

import { createAdminClient } from '@/lib/supabase/server'
import { sendDiscordNotification, sendWeLPRUNotification, type DiscordEmbed } from '@/lib/notifications'
import { formatThaiDate } from '@/lib/formatThaiDate'
import { computeBangkokDeadline, formatBangkokDate, formatLoanReturnTime, getBangkokDateStr, getLoanDaysOverdue } from '@/lib/domain/loan-deadline'
import { recordLoanReminder } from '@/lib/loan-reminders'

export interface AutomationTaskResult {
    totalEvaluated: number
    actionTaken: number
    errors: string[]
}

export interface DailyAutomationResult {
    success: boolean
    timestamp: string
    overdue: AutomationTaskResult
    dueSoon: AutomationTaskResult
    expiredReservations: AutomationTaskResult
    summaryMessage: string
}

const TWENTY_HOURS_MS = 20 * 60 * 60 * 1000
const DAILY_PAGE_SIZE = 500

type DailyRow = { id: string }
type DailyQuery<T extends DailyRow> = PromiseLike<{
    data: T[] | null
    error: { message: string } | null
}> & {
    order: (column: string) => DailyQuery<T>
    limit: (count: number) => DailyQuery<T>
    gt: (column: string, value: string) => DailyQuery<T>
}

async function readDailyRows<T extends DailyRow>(buildQuery: () => DailyQuery<T>): Promise<T[]> {
    const rows: T[] = []
    let after: string | undefined
    for (;;) {
        const query = buildQuery().order('id').limit(DAILY_PAGE_SIZE)
        const { data, error } = await (after ? query.gt('id', after) : query)
        if (error) throw new Error(error.message)
        if (!data?.length) return rows
        rows.push(...data)
        after = data[data.length - 1].id
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Process Overdue Loans
// ─────────────────────────────────────────────────────────────────────────────

async function processOverdueLoans(admin: any, now: Date): Promise<AutomationTaskResult> {
    const result: AutomationTaskResult = { totalEvaluated: 0, actionTaken: 0, errors: [] }

    try {
        const loans = await readDailyRows<any>(() => admin
            .from('loanRequests')
            .select(`
                id,
                user_id,
                equipment_id,
                start_date,
                end_date,
                return_time,
                status,
                last_reminder_at,
                profiles!fk_loanrequests_profiles(id, first_name, last_name, email, phone_number, user_id, departments(name)),
                equipment(id, name, equipment_number)
            `)
            .eq('status', 'approved'))

        if (!loans || loans.length === 0) return result

        result.totalEvaluated = loans.length
        const overdueItems: Array<{
            loanId: string
            borrowerName: string
            dept: string
            phone: string
            equipmentName: string
            equipmentNumber: string
            daysOverdue: number
            dueDateFormatted: string
            dueTimeStr: string
        }> = []

        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

        for (const loan of loans) {
            try {
                const daysOverdue = getLoanDaysOverdue(loan, now)
                if (!daysOverdue) continue

                // Check 20-hour idempotency
                if (loan.last_reminder_at) {
                    const lastReminded = new Date(loan.last_reminder_at)
                    if (now.getTime() - lastReminded.getTime() < TWENTY_HOURS_MS) {
                        continue // Already reminded today
                    }
                }

                const profile = loan.profiles as any
                const equipment = loan.equipment as any
                const borrowerName = `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || 'ไม่ทราบชื่อ'
                const dept = profile?.departments?.name || '-'
                const phone = profile?.phone_number || '-'
                const equipmentName = equipment?.name || 'อุปกรณ์'
                const equipmentNumber = equipment?.equipment_number || '-'
                const timeStr = formatLoanReturnTime(loan.return_time)

                if (!await recordLoanReminder(admin, loan, now, {
                    type: 'loan_overdue',
                    title: 'แจ้งเตือน: เลยกำหนดคืนอุปกรณ์ ⚠️',
                    message: `อุปกรณ์ ${equipmentName} (#${equipmentNumber}) เลยกำหนดส่งคืนมาแล้ว ${daysOverdue} วัน กรุณานำส่งคืนที่เคาน์เตอร์บริการโดยด่วนที่สุด`,
                })) continue

                // 2. WeLPRU Push Notification if user_id (Student/Staff code) exists
                const studentWelpruId = profile?.user_id
                if (studentWelpruId) {
                    await sendWeLPRUNotification({
                        userIds: [studentWelpruId],
                        title: 'แจ้งเตือนเลยกำหนดส่งคืนอุปกรณ์ ⚠️',
                        body: `คอมพิวเตอร์/อุปกรณ์ ${equipmentName} เลยกำหนดส่งคืนมาแล้ว ${daysOverdue} วัน กรุณานำมาคืนโดยด่วน`,
                        link: `${appUrl}/my-loans`
                    })
                }

                overdueItems.push({
                    loanId: loan.id,
                    borrowerName,
                    dept,
                    phone,
                    equipmentName,
                    equipmentNumber,
                    daysOverdue,
                    dueDateFormatted: formatBangkokDate(loan.end_date),
                    dueTimeStr: timeStr
                })

                result.actionTaken++
            } catch (itemErr: any) {
                result.errors.push(`Loan ${loan.id}: ${itemErr.message}`)
            }
        }

        // 4. Send Combined Discord Embed to Staff channel if any overdue items reminded
        if (overdueItems.length > 0) {
            const fields = overdueItems.slice(0, 15).map(item => ({
                name: `📦 ${item.equipmentName} (#${item.equipmentNumber})`,
                value: `👤 **ผู้ยืม:** ${item.borrowerName} (${item.dept})\n📞 **โทร:** ${item.phone}\n📅 **กำหนดเดิม:** ${item.dueDateFormatted} (${item.dueTimeStr} น.)\n⚠️ **เลยกำหนด:** \`${item.daysOverdue} วัน\``,
                inline: false
            }))

            if (overdueItems.length > 15) {
                fields.push({
                    name: `...และอีก ${overdueItems.length - 15} รายการ`,
                    value: `[คลิกเพื่อตรวจสอบรายการทั้งหมดที่หน้าค้างส่ง](${appUrl}/staff/overdue)`,
                    inline: false
                })
            }

            const embed: DiscordEmbed = {
                title: `🚨 แจ้งเตือน: พบอุปกรณ์ค้างส่ง (${overdueItems.length} รายการ)`,
                description: `ระบบได้ทำการตรวจพบอุปกรณ์ที่เกินกำหนดส่งคืนประจำวัน และส่งข้อความเตือนไปยังผู้ยืมแล้ว`,
                color: 0xEF4444, // Red
                fields,
                timestamp: now.toISOString(),
                footer: { text: 'ระบบงานอัตโนมัติประจำวัน • ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์' }
            }

            await sendDiscordNotification({ embeds: [embed] }, 'loan')
        }
    } catch (err: any) {
        result.errors.push(`processOverdueLoans fatal: ${err.message}`)
    }

    return result
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Process Loans Due Soon (Today or Tomorrow)
// ─────────────────────────────────────────────────────────────────────────────

async function processDueSoonLoans(admin: any, now: Date): Promise<AutomationTaskResult> {
    const result: AutomationTaskResult = { totalEvaluated: 0, actionTaken: 0, errors: [] }

    try {
        const loans = await readDailyRows<any>(() => admin
            .from('loanRequests')
            .select(`
                id,
                user_id,
                equipment_id,
                start_date,
                end_date,
                return_time,
                status,
                last_reminder_at,
                profiles!fk_loanrequests_profiles(id, first_name, last_name, email, phone_number, user_id, departments(name)),
                equipment(id, name, equipment_number)
            `)
            .eq('status', 'approved'))

        if (!loans || loans.length === 0) return result

        result.totalEvaluated = loans.length
        const todayStr = getBangkokDateStr(now)
        const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000)
        const tomorrowStr = getBangkokDateStr(tomorrow)

        const dueSoonItems: Array<{
            loanId: string
            borrowerName: string
            dept: string
            equipmentName: string
            equipmentNumber: string
            targetDayText: string
            dueDateFormatted: string
            dueTimeStr: string
        }> = []

        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

        for (const loan of loans) {
            try {
                const deadline = computeBangkokDeadline(loan.end_date, loan.return_time)
                if (!(deadline.getTime() > now.getTime())) continue

                const loanDueDateStr = getBangkokDateStr(deadline)
                const isDueToday = loanDueDateStr === todayStr
                const isDueTomorrow = loanDueDateStr === tomorrowStr

                if (!isDueToday && !isDueTomorrow) {
                    continue
                }

                // Check 20-hour idempotency
                if (loan.last_reminder_at) {
                    const lastReminded = new Date(loan.last_reminder_at)
                    if (now.getTime() - lastReminded.getTime() < TWENTY_HOURS_MS) {
                        continue
                    }
                }

                const profile = loan.profiles as any
                const equipment = loan.equipment as any
                const borrowerName = `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || 'ไม่ทราบชื่อ'
                const dept = profile?.departments?.name || '-'
                const equipmentName = equipment?.name || 'อุปกรณ์'
                const equipmentNumber = equipment?.equipment_number || '-'
                const timeStr = formatLoanReturnTime(loan.return_time)
                const dayText = isDueToday ? 'วันนี้' : 'วันพรุ่งนี้'

                if (!await recordLoanReminder(admin, loan, now, {
                    type: 'loan_due_soon',
                    title: `เตือนล่วงหน้า: ครบกำหนดคืนอุปกรณ์${dayText} ⏰`,
                    message: `อุปกรณ์ ${equipmentName} (#${equipmentNumber}) มีกำหนดส่งคืน${dayText} (${formatBangkokDate(deadline)} เวลา ${timeStr} น.) กรุณาเตรียมนำส่งคืนที่เคาน์เตอร์`,
                })) continue

                // 2. WeLPRU Push Notification if user_id exists
                const studentWelpruId = profile?.user_id
                if (studentWelpruId) {
                    await sendWeLPRUNotification({
                        userIds: [studentWelpruId],
                        title: `เตือนใกล้ครบกำหนดคืนอุปกรณ์ ⏰`,
                        body: `อุปกรณ์ ${equipmentName} มีกำหนดส่งคืน${dayText} เวลา ${timeStr} น. กรุณาเตรียมนำส่งคืน`,
                        link: `${appUrl}/my-loans`
                    })
                }

                dueSoonItems.push({
                    loanId: loan.id,
                    borrowerName,
                    dept,
                    equipmentName,
                    equipmentNumber,
                    targetDayText: dayText,
                    dueDateFormatted: formatBangkokDate(deadline),
                    dueTimeStr: timeStr
                })

                result.actionTaken++
            } catch (itemErr: any) {
                result.errors.push(`DueSoon Loan ${loan.id}: ${itemErr.message}`)
            }
        }

        // 4. Send Combined Discord Embed to Staff channel
        if (dueSoonItems.length > 0) {
            const fields = dueSoonItems.slice(0, 15).map(item => ({
                name: `📦 ${item.equipmentName} (#${item.equipmentNumber})`,
                value: `👤 **ผู้ยืม:** ${item.borrowerName} (${item.dept})\n📅 **กำหนดส่งคืน:** ${item.targetDayText} (${item.dueDateFormatted} เวลา ${item.dueTimeStr} น.)`,
                inline: false
            }))

            const embed: DiscordEmbed = {
                title: `⏰ แจ้งเตือน: อุปกรณ์ใกล้ครบกำหนดส่งคืน (${dueSoonItems.length} รายการ)`,
                description: `รายการอุปกรณ์ที่จะครบกำหนดส่งคืนในวันนี้/พรุ่งนี้ ระบบได้ทำการแจ้งเตือนผู้ยืมเรียบร้อยแล้ว`,
                color: 0xF59E0B, // Amber
                fields,
                timestamp: now.toISOString(),
                footer: { text: 'ระบบงานอัตโนมัติประจำวัน • ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์' }
            }

            await sendDiscordNotification({ embeds: [embed] }, 'loan')
        }
    } catch (err: any) {
        result.errors.push(`processDueSoonLoans fatal: ${err.message}`)
    }

    return result
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Process Expired Reservations Cleanup
// ─────────────────────────────────────────────────────────────────────────────

type ExpirableReservation = {
    id: string
    user_id: string | null
    start_date: string
    end_date: string
    return_time: string | null
    status: 'pending' | 'approved' | 'ready'
    updated_at: string | null
    equipment: { name: string; equipment_number: string } | null
}

type ReservationRecipient = {
    id: string
    first_name: string | null
    last_name: string | null
    user_id: string | null
    departments: { name: string } | null
}

async function processExpiredReservations(admin: any, now: Date): Promise<AutomationTaskResult> {
    const result: AutomationTaskResult = { totalEvaluated: 0, actionTaken: 0, errors: [] }

    try {
        const reservations = await readDailyRows<any>(() => admin
            .from('reservations')
            .select(`
                id,
                user_id,
                start_date,
                end_date,
                return_time,
                status,
                updated_at,
                equipment(name, equipment_number)
            `)
            .in('status', ['pending', 'approved', 'ready']))

        if (!reservations || reservations.length === 0) return result

        result.totalEvaluated = reservations.length
        const todayStr = getBangkokDateStr(now)
        const due = (reservations as ExpirableReservation[]).filter(res =>
            getBangkokDateStr(new Date(res.start_date)) < todayStr ||
            computeBangkokDeadline(res.end_date, res.return_time).getTime() < now.getTime()
        )
        const recipientIds = Array.from(new Set(due.flatMap(res => res.user_id ? [res.user_id] : [])))
        const recipients = new Map<string, ReservationRecipient>()
        // Keep PostgREST's URL short even when many reservations expire together.
        for (let offset = 0; offset < recipientIds.length; offset += 100) {
            const { data: profiles, error: profileError } = await admin
                .from('profiles')
                .select('id, first_name, last_name, user_id, departments(name)')
                .in('id', recipientIds.slice(offset, offset + 100))
            if (profileError) {
                result.errors.push(`Fetch reservation profiles failed: ${profileError.message}`)
                return result
            }
            for (const profile of (profiles ?? []) as ReservationRecipient[]) {
                recipients.set(profile.id, profile)
            }
        }
        const expiredItems: Array<{
            id: string
            reserverName: string
            dept: string
            equipmentName: string
            equipmentNumber: string
            reservedDateFormatted: string
        }> = []

        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

        for (const res of due) {
            try {
                const profile = res.user_id ? recipients.get(res.user_id) : undefined
                const equipment = res.equipment
                const reserverName = `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || 'ไม่ทราบชื่อ'
                const dept = profile?.departments?.name || '-'
                const equipmentName = equipment?.name || 'อุปกรณ์'
                const equipmentNumber = equipment?.equipment_number || '-'

                // Match the observed state and version in the same update that expires the row.
                const update = admin
                    .from('reservations')
                    .update({
                        status: 'expired',
                        rejection_reason: 'ยกเลิกอัตโนมัติเนื่องจากเลยกำหนดวันรับอุปกรณ์ข้ามวัน',
                        updated_at: now.toISOString()
                    })
                    .eq('id', res.id)
                    .eq('status', res.status)
                const current = res.updated_at === null
                    ? update.is('updated_at', null)
                    : update.eq('updated_at', res.updated_at)
                const { data: expired, error: updateErr } = await current.select('id').maybeSingle()

                if (updateErr) {
                    result.errors.push(`Update reservation ${res.id} failed: ${updateErr.message}`)
                    continue
                }
                if (!expired) continue

                // 2. Insert in-app DB notification
                if (res.user_id) {
                    const { error: notifyError } = await admin.from('notifications').insert({
                        user_id: res.user_id,
                        type: 'reservation_expired',
                        title: 'การจองถูกยกเลิกเนื่องจากเลยกำหนดรับ ⌛',
                        message: `การจองอุปกรณ์ ${equipmentName} (#${equipmentNumber}) ถูกยกเลิกอัตโนมัติเนื่องจากท่านไม่ได้มารับอุปกรณ์ตามวันเวลาที่กำหนด`,
                        related_entity_id: res.id
                    })
                    if (notifyError) result.errors.push(`Notify reservation ${res.id} failed: ${notifyError.message}`)
                }

                // 3. WeLPRU push notification
                const studentWelpruId = profile?.user_id
                if (studentWelpruId) {
                    await sendWeLPRUNotification({
                        userIds: [studentWelpruId],
                        title: 'การจองอุปกรณ์หมดอายุ ⌛',
                        body: `การจอง ${equipmentName} ถูกยกเลิกอัตโนมัติเนื่องจากเลยกำหนดเวลารับอุปกรณ์`,
                        link: `${appUrl}/my-reservations`
                    })
                }

                expiredItems.push({
                    id: res.id,
                    reserverName,
                    dept,
                    equipmentName,
                    equipmentNumber,
                    reservedDateFormatted: formatThaiDate(res.start_date)
                })

                result.actionTaken++
            } catch (itemErr: any) {
                result.errors.push(`Reservation ${res.id}: ${itemErr.message}`)
            }
        }

        // 4. Send Combined Discord Embed to Reservation channel
        if (expiredItems.length > 0) {
            const fields = expiredItems.slice(0, 15).map(item => ({
                name: `📦 ${item.equipmentName} (#${item.equipmentNumber})`,
                value: `👤 **ผู้จอง:** ${item.reserverName} (${item.dept})\n📅 **วันที่จองไว้:** ${item.reservedDateFormatted}\n🚫 **สถานะใหม่:** ยกเลิกเนื่องจากเลยกำหนดรับ (Expired)`,
                inline: false
            }))

            const embed: DiscordEmbed = {
                title: `⌛ เคลียร์คิวจองหมดเวลา (${expiredItems.length} รายการ)`,
                description: `ระบบได้ทำการยกเลิกรายการจองที่เลยกำหนดรับของข้ามวัน เพื่อให้อุปกรณ์กลับมาพร้อมใช้งานสำหรับผู้ใช้อื่น`,
                color: 0x6B7280, // Gray
                fields,
                timestamp: now.toISOString(),
                footer: { text: 'ระบบงานอัตโนมัติประจำวัน • ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์' }
            }

            await sendDiscordNotification({ embeds: [embed] }, 'reservation')
        }
    } catch (err: any) {
        result.errors.push(`processExpiredReservations fatal: ${err.message}`)
    }

    return result
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Orchestrator
// ─────────────────────────────────────────────────────────────────────────────

export async function runDailyAutomation(): Promise<DailyAutomationResult> {
    const now = new Date()
    const admin = createAdminClient()

    console.log(`[DailyAutomation] Started at ${now.toISOString()}`)

    const [overdue, dueSoon, expiredReservations] = await Promise.all([
        processOverdueLoans(admin, now),
        processDueSoonLoans(admin, now),
        processExpiredReservations(admin, now)
    ])

    const totalActions = overdue.actionTaken + dueSoon.actionTaken + expiredReservations.actionTaken
    const allErrors = [...overdue.errors, ...dueSoon.errors, ...expiredReservations.errors]
    const success = allErrors.length === 0

    const outcome = success ? 'รันงานอัตโนมัติสำเร็จ' : 'งานอัตโนมัติเสร็จโดยพบข้อผิดพลาด'
    const summaryMessage = `${outcome} • เตือนค้างส่ง ${overdue.actionTaken} รายการ • เตือนใกล้ครบกำหนด ${dueSoon.actionTaken} รายการ • ยกเลิกคิวจองหมดอายุ ${expiredReservations.actionTaken} รายการ`

    console.log(`[DailyAutomation] Finished. Actions taken: ${totalActions}, Errors: ${allErrors.length}`)

    return {
        success,
        timestamp: now.toISOString(),
        overdue,
        dueSoon,
        expiredReservations,
        summaryMessage
    }
}

'use server'

import { scheduleOutboxDelivery } from '@/lib/cron/outbox'
import { getAppUrl } from '@/lib/app-url'
import { createAdminClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { sendDiscordNotification } from '@/lib/notifications'
import { notifyAndLog } from '@/lib/serverNotify'
import { formatThaiDate, formatThaiDateTime } from '@/lib/formatThaiDate'
import { convertReservationSchema, parseReservationFormData } from '@/lib/schemas'
import { validateBooking, getInitialStatus, isStaffOrAdmin } from '@/lib/domain'
import { requireApprovedBorrower, requireStaff } from '@/lib/auth-guard'
import type { PickupReservationResult } from '@/supabase/types'
import { getBookingCapacityError, checkBookingWindowAndEvaluation } from '@/lib/domain/borrower-booking-policy'

export async function submitReservationRequest(formData: FormData) {
    const { supabase, user, profile, error: authError } = await requireApprovedBorrower()
    if (!profile) return { error: authError }

    const parsed = parseReservationFormData(formData)
    if (!parsed.success) {
        const firstError = parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง'
        return { error: firstError }
    }

    const { equipmentId, startDate, endDate, pickupTime, returnTime } = parsed.data
    const window = await checkBookingWindowAndEvaluation(supabase, profile, { kind: 'reservation', startDate, endDate, pickupTime, returnTime })
    if (!window.ok) return { error: window.error }
    const { start, end, pickupTime: cleanPickupTime, returnTime: cleanReturnTime, durationDays } = window

    const fullName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim()
    const dept = profile.departments?.name || '-'
    const validation = await validateBooking({
        userId: user.id,
        equipmentId,
        startDate: start,
        endDate: end,
        bookingType: 'reservation',
        userRole: profile.role
    })

    if (!validation.valid) {
        if (validation.errorCode === 'TIME_CONFLICT') {
            const alertMessage = `
⚠️ **แจ้งเตือนการจองซ้ำซ้อน (Anomaly Detected)**

มีการพยายามจองอุปกรณ์ในช่วงเวลาที่ไม่ว่าง
👤 **ผู้ทำรายการ:** ${fullName} (${dept})
📦 **รหัสอุปกรณ์ที่ขอ:** ${equipmentId}
📅 **ช่วงเวลาที่ขอ:** ${formatThaiDateTime(start)} - ${formatThaiDateTime(end)}

ระบบได้ทำการระงับการจองนี้แล้ว
`.trim()
            await sendDiscordNotification(alertMessage, 'maintenance')
        }
        return { error: validation.error || 'การจองไม่ถูกต้อง' }
    }

    const isSelfAction = isStaffOrAdmin(profile.role)
    const status = getInitialStatus(profile.role)

    const { data: insertedReservation, error } = await supabase
        .from('reservations')
        .insert({
            user_id: user.id,
            equipment_id: equipmentId,
            start_date: start.toISOString(),
            end_date: end.toISOString(),
            status,
            pickup_time: cleanPickupTime,
            return_time: cleanReturnTime,
            approved_at: isSelfAction ? new Date().toISOString() : null,
            approved_by: isSelfAction ? user.id : null
        })
        .select('id, equipment(name, equipment_number)')
        .single<{ id: string; equipment: { name: string; equipment_number: string } | null }>()

    if (error) {
        const capacityError = getBookingCapacityError(error)
        if (capacityError) return { error: capacityError }
        console.error('Reservation error:', error)
        if (error.message.includes('OVERLAP')) {
            return { error: 'ช่วงเวลาที่เลือกซ้อนทับกับการจองอื่น' }
        }
        return { error: 'ไม่สามารถสร้างการจองได้' }
    }

    try {
        const equipmentName = insertedReservation.equipment?.name || 'ไม่ทราบชื่อ'
        const equipmentNumber = insertedReservation.equipment?.equipment_number || '-'
        const appUrl = getAppUrl()

        const timePickupStr = cleanPickupTime ? ` เวลา ${cleanPickupTime.slice(0, 5)} น.` : ''
        const timeReturnStr = cleanReturnTime ? ` เวลา ${cleanReturnTime.slice(0, 5)} น.` : ''

        const message = `
**📅 คำขอจองอุปกรณ์ใหม่**

👤 **ผู้จอง:** ${fullName}
🏢 **หน่วยงาน:** ${dept}
📧 **อีเมล:** ${profile.email}

📦 **อุปกรณ์:** ${equipmentName}
🔖 **รหัส:** #${equipmentNumber}

📅 **วันที่รับ:** ${formatThaiDate(startDate)}${timePickupStr}
📅 **วันที่คืน:** ${formatThaiDate(endDate)}${timeReturnStr}
⏱️ **ระยะเวลา:** ${durationDays} วัน

🔗 [ตรวจสอบคำขอ](${appUrl}/admin/reservations)
        `.trim()

        await notifyAndLog({
            eventKey: 'new_reservation_request',
            discordMessage: message,
            discordEmbed: {
                title: '📅 คำขอจองอุปกรณ์ใหม่',
                description: `มีผู้ใช้ส่งคำขอจองอุปกรณ์ใหม่ กรุณาตรวจสอบและพิจารณาอนุมัติ`,
                color: 0xEAB308,
                fields: [
                    { name: '👤 ผู้จอง', value: `${fullName}\n🏢 ${dept}`, inline: true },
                    { name: '📦 อุปกรณ์', value: `${equipmentName}\n🔖 #${equipmentNumber}`, inline: true },
                    { name: '⏱️ ระยะเวลา', value: `${durationDays} วัน`, inline: true },
                    { name: '📅 วันที่รับ', value: `${formatThaiDate(startDate)}${timePickupStr}`, inline: true },
                    { name: '📅 วันที่คืน', value: `${formatThaiDate(endDate)}${timeReturnStr}`, inline: true },
                    { name: '🔗 ตรวจสอบคำขอ', value: `[คลิกเพื่อไปยังหน้ารายการจอง](${appUrl}/admin/reservations)`, inline: false }
                ],
                timestamp: new Date().toISOString(),
                footer: { text: 'ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์' }
            },
            discordType: 'reservation',
            welpruUserIds: profile.user_id ? [profile.user_id] : [],
            welpruVariables: {
                reserver: fullName,
                equipment: equipmentName,
                start_date: `${formatThaiDate(startDate)}${timePickupStr}`,
                end_date: `${formatThaiDate(endDate)}${timeReturnStr}`,
            },
            welpruLink: `${appUrl}/my-reservations`,
        })
    } catch (notifyError) {
        console.error('Notification failed:', notifyError)
        // Don't fail the request if notification fails
    }

    revalidatePath('/my-reservations')
    revalidatePath('/equipment')

    return { success: true, reservationId: insertedReservation.id }
}

/** Commits a pickup and its notification event in a single transaction. */
export async function convertReservationToLoanAction(
    reservationId: string
): Promise<{ success: boolean; error?: string; loanId?: string }> {
    const parsed = convertReservationSchema.safeParse({ reservationId })
    if (!parsed.success) return { success: false, error: 'ข้อมูลไม่ถูกต้อง' }

    const { user, profile, error: authError } = await requireStaff()
    if (authError || !user || !profile) {
        return { success: false, error: authError || 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    try {
        const { data: pickup, error } = await createAdminClient()
            .rpc('pickup_reservation_atomic', {
                p_reservation_id: parsed.data.reservationId,
                p_source: 'staff',
                p_actor_id: user.id,
            })
            .single()
            .overrideTypes<PickupReservationResult, { merge: false }>()

        if (error || !pickup) {
            if (error?.code === 'P0002') return { success: false, error: 'ไม่พบข้อมูลการจอง' }
            if (error?.code === '42501') return { success: false, error: 'ไม่มีสิทธิ์ดำเนินการ' }
            if (error?.code === 'PT409') return { success: false, error: error.message }
            if (error?.message.startsWith('USER_NOT_APPROVED:')) {
                return { success: false, error: 'ผู้ใช้นี้ยังไม่ได้รับการอนุมัติบัญชี' }
            }
            if (error?.message.startsWith('OVERLAP_LOAN:')) {
                return { success: false, error: 'ช่วงเวลาที่เลือกซ้อนทับกับการจองหรือยืมอื่น' }
            }
            console.error('[convertReservationToLoanAction] RPC failed', error?.code)
            return { success: false, error: 'ไม่สามารถสร้างคำขอยืมได้' }
        }

        if (pickup.applied) scheduleOutboxDelivery()
        revalidatePath('/my-reservations')
        revalidatePath('/my-loans')
        revalidatePath('/staff/reservations')
        revalidatePath('/admin/reservations')
        revalidatePath('/staff/loans')

        return { success: true, loanId: pickup.loan_id }
    } catch {
        console.error('[convertReservationToLoanAction] Unexpected error')
        return { success: false, error: 'เกิดข้อผิดพลาดที่ไม่คาดคิด' }
    }
}

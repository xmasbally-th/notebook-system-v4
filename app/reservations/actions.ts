'use server'

import { createClient, createAdminClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { sendDiscordNotification } from '@/lib/notifications'
import { notifyAndLog } from '@/lib/serverNotify'
import { formatThaiDate, formatThaiTime, formatThaiDateTime } from '@/lib/formatThaiDate'
import { convertReservationSchema, parseReservationFormData } from '@/lib/schemas'
import { validateBooking, getInitialStatus, isStaffOrAdmin } from '@/lib/domain'
import { requireApprovedUser, requireStaff } from '@/lib/auth-guard'
import type { PickupReservationResult } from '@/supabase/types'
import { getBookingCapacityError, readBookingPolicy, readPendingEvaluationCount, validateBookingWindow } from '@/lib/domain/borrower-booking-policy'

export async function submitReservationRequest(formData: FormData) {
    // 1. Auth Guard — requires approved user
    const { user, error: authError } = await requireApprovedUser()
    if (authError || !user) {
        return { error: authError || 'กรุณาเข้าสู่ระบบก่อน' }
    }

    const supabase = await createClient()

    // Fetch extended profile info needed for notifications
    const { data: profile } = await (supabase as any)
        .from('profiles')
        .select('role, first_name, last_name, email, user_type, user_id, departments(name)')
        .eq('id', user.id)
        .single()

    if (!profile) {
        return { error: 'ไม่พบข้อมูลผู้ใช้' }
    }
    if (!profile.user_type) {
        return { error: 'ประเภทผู้ยืมยังไม่ได้รับการอนุมัติ กรุณาติดต่อผู้ดูแลระบบหรือส่งคำขอในหน้าโปรไฟล์' }
    }

    // 2. Parse & Validate Data with Zod
    const parsed = parseReservationFormData(formData)
    if (!parsed.success) {
        const firstError = parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง'
        return { error: firstError }
    }

    const { equipmentId, startDate, endDate, pickupTime, returnTime } = parsed.data
    const policy = await readBookingPolicy(supabase, profile.user_type)
    if (!policy) return { error: 'ไม่สามารถตรวจสอบการตั้งค่าการจองได้ กรุณาลองใหม่' }

    const window = validateBookingWindow(policy, { kind: 'reservation', startDate, endDate, pickupTime, returnTime })
    if (!window.ok) return { error: window.error }
    const { start, end, pickupTime: cleanPickupTime, returnTime: cleanReturnTime, durationDays } = window

    const pendingEvaluations = await readPendingEvaluationCount(supabase, user.id, policy)
    if (pendingEvaluations === null) return { error: 'ไม่สามารถตรวจสอบแบบประเมินได้ กรุณาลองใหม่' }
    if (pendingEvaluations > 0) {
        return { error: `คุณมีรายการยืมอุปกรณ์ที่ส่งคืนแล้วแต่ยังไม่ได้ทำแบบประเมินความพึงพอใจ (${pendingEvaluations} รายการ) กรุณาทำแบบประเมินความพึงพอใจก่อนทำการจองใหม่` }
    }
    // 3. Domain Validation (Conflicts)
    const validation = await validateBooking({
        userId: user.id,
        equipmentId,
        startDate: start,
        endDate: end,
        bookingType: 'reservation',
        userRole: (profile.role as any) || 'user'
    })

    if (!validation.valid) {
        if (validation.errorCode === 'TIME_CONFLICT') {
            // Anomaly Detection Notification
            const fullName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim()
            const dept = profile.departments?.name || '-'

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

    // 4. Create Reservation
    const isSelfAction = isStaffOrAdmin(profile.role)
    const status = getInitialStatus(profile.role)

    const { data: insertedReservation, error } = await (supabase as any)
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
        .single()

    if (error) {
        const capacityError = getBookingCapacityError(error)
        if (capacityError) return { error: capacityError }
        console.error('Reservation error:', error)
        if (error.message.includes('OVERLAP')) {
            return { error: 'ช่วงเวลาที่เลือกซ้อนทับกับการจองอื่น' }
        }
        return { error: 'ไม่สามารถสร้างการจองได้' }
    }

    // 5. Notify
    try {
        const fullName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim()
        const dept = profile.departments?.name || '-'
        const equipmentName = insertedReservation.equipment?.name || 'ไม่ทราบชื่อ'
        const equipmentNumber = insertedReservation.equipment?.equipment_number || '-'
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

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

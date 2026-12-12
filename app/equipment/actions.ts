'use server'

import { getAppUrl } from '@/lib/app-url'
import { sendDiscordNotification } from '@/lib/notifications'
import { notifyAndLog } from '@/lib/serverNotify'
import { revalidatePath } from 'next/cache'
import { formatThaiDate, formatThaiDateTime } from '@/lib/formatThaiDate'
import { parseLoanFormData } from '@/lib/schemas'
import { isStaffOrAdmin, validateBooking } from '@/lib/domain'
import { requireApprovedBorrower } from '@/lib/auth-guard'
import { verifyCounterToken } from '@/lib/counter-session'
import { getBookingCapacityError, checkBookingWindowAndEvaluation } from '@/lib/domain/borrower-booking-policy'

export async function submitLoanRequest(_prevState: unknown, formData: FormData) {
    const { supabase, user, profile, error: authError } = await requireApprovedBorrower()
    if (!profile) return { error: authError }

    const parsed = parseLoanFormData(formData)
    if (!parsed.success) {
        const firstError = parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง'
        return { error: firstError }
    }

    const { equipmentId, endDate, returnTime } = parsed.data

    const isCounterVerified = verifyCounterToken(formData.get('counterToken'), equipmentId)
    if (!isStaffOrAdmin(profile.role) && !isCounterVerified) {
        return { error: 'การยืมอุปกรณ์ทันที ต้องทำรายการโดยสแกน QR Code บนตัวเครื่องอุปกรณ์ด้วยมือถือเท่านั้น' }
    }

    const window = await checkBookingWindowAndEvaluation(supabase, profile, { kind: 'loan', endDate, returnTime })
    if (!window.ok) return { error: window.error }
    const { start, end, returnTime: cleanReturnTime, startDate, endDate: returnDate } = window

    const { data: equipment, error: equipmentError } = await supabase.from('equipment')
        .select('name, equipment_number').eq('id', equipmentId).maybeSingle()
    if (equipmentError) return { error: 'ไม่สามารถตรวจสอบข้อมูลอุปกรณ์ได้ กรุณาลองใหม่' }
    if (!equipment) return { error: 'ไม่พบข้อมูลอุปกรณ์' }

    const fullName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim()
    const dept = profile.departments?.name || '-'
    const equipmentName = equipment.name || 'ไม่ทราบชื่อ'
    const equipmentNumber = equipment.equipment_number || '-'
    const validation = await validateBooking({
        userId: user.id,
        equipmentId,
        startDate: start,
        endDate: end,
        bookingType: 'loan',
        userRole: profile.role
    })

    if (!validation.valid) {
        if (validation.errorCode === 'TIME_CONFLICT') {
            const alertMessage = `
⚠️ **แจ้งเตือนระวังการยืมซ้ำซ้อน (Anomaly Detected)**

มีการพยายามยืมอุปกรณ์ที่ถูกจองหรือใช้งานอยู่แล้วในช่วงเวลาดังกล่าว
👤 **ผู้ทำรายการ:** ${fullName} (${dept})
📦 **อุปกรณ์:** ${equipmentName} (#${equipmentNumber})
📅 **ช่วงเวลาที่ขอ:** ${formatThaiDateTime(start)} - ${formatThaiDateTime(end)}

ระบบได้ทำการระงับการยืมนี้แล้ว กรุณาตรวจสอบหากมีความผิดปกติเพิ่มเติม
`.trim()
            await sendDiscordNotification(alertMessage, 'maintenance')
        }
        return { error: validation.error || 'การยืมไม่ถูกต้อง' }
    }

    const insertData = {
        user_id: user.id,
        equipment_id: equipmentId,
        start_date: start.toISOString(),
        end_date: end.toISOString(),
        return_time: cleanReturnTime,
        status: 'pending',
        reason: isCounterVerified ? '📱 [สแกน QR บนตัวเครื่อง]' : '⚡ [สร้างโดยเจ้าหน้าที่]'
    }
    const { error } = await supabase.from('loanRequests').insert(insertData)

    if (error) {
        return { error: getBookingCapacityError(error) || `เกิดข้อผิดพลาด: ${error.message}` }
    }

    const formattedReturnTime = cleanReturnTime.slice(0, 5)

    const message = `
**📋 คำขอยืมอุปกรณ์ใหม่**

👤 **ผู้ยืม:** ${fullName}
🏢 **หน่วยงาน:** ${dept}

📦 **อุปกรณ์:** ${equipmentName}
🔖 **รหัส:** #${equipmentNumber}

📅 **วันที่ยืม:** ${formatThaiDate(startDate)}
📅 **วันที่คืน:** ${formatThaiDate(returnDate)}
⏰ **เวลาที่คืน:** ${formattedReturnTime}
    `.trim()

    const appUrl = getAppUrl()

    await notifyAndLog({
        eventKey: 'new_loan_request',
        discordMessage: message,
        discordType: 'loan',
        welpruUserIds: profile.user_id ? [profile.user_id] : [],
        welpruVariables: {
            borrower: fullName,
            equipment: equipmentName,
            start_date: formatThaiDate(startDate),
            end_date: formatThaiDate(returnDate),
        },
        welpruLink: `${appUrl}/my-loans`,
    })

    revalidatePath('/')
    revalidatePath('/my-loans')
    return { success: true }
}

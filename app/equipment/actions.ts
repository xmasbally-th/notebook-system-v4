'use server'

import { createClient } from '@/lib/supabase/server'
import { sendDiscordNotification } from '@/lib/notifications'
import { notifyAndLog } from '@/lib/serverNotify'
import { revalidatePath } from 'next/cache'
import { formatThaiDate, formatThaiDateTime } from '@/lib/formatThaiDate'
import { parseLoanFormData } from '@/lib/schemas'
import { validateBooking } from '@/lib/domain'
import { requireApprovedUser } from '@/lib/auth-guard'
import { verifyCounterToken } from '@/lib/counter-session'

import { getBookingCapacityError, readBookingPolicy, readPendingEvaluationCount, validateBookingWindow } from '@/lib/domain/borrower-booking-policy'

export async function submitLoanRequest(prevState: any, formData: FormData) {
    // 1. Auth Guard — requires approved user
    const { user, error: authError } = await requireApprovedUser()
    if (authError || !user) {
        return { error: authError || 'กรุณาเข้าสู่ระบบก่อน' }
    }

    const supabase = await createClient()

    // Fetch extended profile info for business logic & notifications
    const { data: profile } = await (supabase as any)
        .from('profiles')
        .select('status, role, first_name, last_name, email, user_type, user_id, departments(name)')
        .eq('id', user.id)
        .single()

    if (!profile) {
        return { error: 'ไม่พบข้อมูลผู้ใช้' }
    }
    if (!profile.user_type) {
        return { error: 'ประเภทผู้ยืมยังไม่ได้รับการอนุมัติ กรุณาติดต่อผู้ดูแลระบบหรือส่งคำขอในหน้าโปรไฟล์' }
    }

    // 2. Parse & Validate Data with Zod
    const parsed = parseLoanFormData(formData)
    if (!parsed.success) {
        const firstError = parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง'
        return { error: firstError }
    }

    const { equipmentId, endDate, returnTime } = parsed.data

    // 2.5 Verify Equipment QR Scan (Prevent Remote Instant Loan Abuse)
    const counterToken = formData.get('counterToken') as string | null
    const isStaffOrAdmin = profile.role === 'admin' || profile.role === 'staff'
    let isCounterVerified = false

    if (counterToken) {
        const tokenCheck = verifyCounterToken(counterToken)
        if (tokenCheck.valid && (!tokenCheck.equipmentId || tokenCheck.equipmentId === equipmentId)) {
            isCounterVerified = true
        }
    }

    if (!isStaffOrAdmin && !isCounterVerified) {
        return { error: 'การยืมอุปกรณ์ทันที ต้องทำรายการโดยสแกน QR Code บนตัวเครื่องอุปกรณ์ด้วยมือถือเท่านั้น' }
    }

    const policy = await readBookingPolicy(supabase, profile.user_type)
    if (!policy) return { error: 'ไม่สามารถตรวจสอบการตั้งค่าการยืมได้ กรุณาลองใหม่' }

    const window = validateBookingWindow(policy, { kind: 'loan', endDate, returnTime })
    if (!window.ok) return { error: window.error }
    const { start, end, returnTime: cleanReturnTime, startDate, endDate: returnDate } = window

    const pendingEvaluations = await readPendingEvaluationCount(supabase, user.id, policy)
    if (pendingEvaluations === null) return { error: 'ไม่สามารถตรวจสอบแบบประเมินได้ กรุณาลองใหม่' }
    if (pendingEvaluations > 0) {
        return { error: `คุณมีรายการยืมอุปกรณ์ที่ส่งคืนแล้วแต่ยังไม่ได้ทำแบบประเมินความพึงพอใจ (${pendingEvaluations} รายการ) กรุณาทำแบบประเมินความพึงพอใจก่อนทำการยืมใหม่` }
    }

    const { data: equipment, error: equipmentError } = await supabase.from('equipment')
        .select('name, equipment_number').eq('id', equipmentId).maybeSingle()
    if (equipmentError) return { error: 'ไม่สามารถตรวจสอบข้อมูลอุปกรณ์ได้ กรุณาลองใหม่' }
    if (!equipment) return { error: 'ไม่พบข้อมูลอุปกรณ์' }

    // 5.5 Domain Validation (Conflicts)
    const validation = await validateBooking({
        userId: user.id,
        equipmentId,
        startDate: start,
        endDate: end,
        bookingType: 'loan',
        userRole: (profile.role as any) || 'user'
    })

    if (!validation.valid) {
        if (validation.errorCode === 'TIME_CONFLICT') {
            // Send Admin Alert (Anomaly Detection)
            const fullName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim()
            const dept = profile.departments?.name || '-'
            const equipmentName = equipment?.name || 'ไม่ทราบชื่อ'
            const equipmentNumber = equipment?.equipment_number || '-'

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

    // 6. Create Loan Request
    const insertData: any = {
        user_id: user.id,
        equipment_id: equipmentId,
        start_date: start.toISOString(),
        end_date: end.toISOString(),
        return_time: cleanReturnTime,
        status: 'pending',
        reason: isCounterVerified ? '📱 [สแกน QR บนตัวเครื่อง]' : (isStaffOrAdmin ? '⚡ [สร้างโดยเจ้าหน้าที่]' : null)
    }
    const { data: insertedLoan, error } = await (supabase as any)
        .from('loanRequests')
        .insert(insertData)
        .select('id')
        .single()

    if (error) {
        return { error: getBookingCapacityError(error) || `เกิดข้อผิดพลาด: ${error.message}` }
    }

    // 7. Notify Discord with Thai formatting
    const fullName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim()
    const dept = profile.departments?.name || '-'
    const equipmentName = equipment?.name || 'ไม่ทราบชื่อ'
    const equipmentNumber = equipment?.equipment_number || '-'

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

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

    await notifyAndLog({
        eventKey: 'new_loan_request',
        discordMessage: message,
        discordType: 'loan',
        welpruUserIds: profile?.user_id ? [profile.user_id] : [],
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

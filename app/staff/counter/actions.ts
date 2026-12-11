'use server'

import { createClient, createAdminClient } from '@/lib/supabase/server'
import { requireStaff } from '@/lib/auth-guard'
import { notifyAndLog } from '@/lib/serverNotify'
import { formatThaiDate } from '@/lib/formatThaiDate'
import { getBookingConflictDetails } from '@/lib/domain/bookingValidator'
import { sendDiscordNotification } from '@/lib/notifications'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'

const fastCounterLoanSchema = z.object({
    requestId: z.uuid(),
    equipmentId: z.uuid(),
    borrowerType: z.enum(['internal', 'external']),
    targetUserId: z.uuid().optional(),
    externalBorrowerName: z.string().trim().max(200).optional(),
    externalBorrowerOrg: z.string().trim().max(200).optional(),
    externalBorrowerPhone: z.string().trim().max(30).optional(),
    purpose: z.string().trim().min(2, 'กรุณาระบุวัตถุประสงค์การใช้งาน').max(1000),
    endDate: z.iso.date({ message: 'กรุณาระบุวันที่คืนให้ถูกต้อง' }),
    returnTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/, 'กรุณาระบุเวลาคืนให้ถูกต้อง'),
}).refine(
    ({ borrowerType, targetUserId, externalBorrowerName, externalBorrowerOrg, externalBorrowerPhone }) =>
        borrowerType === 'internal' ? !!targetUserId && !externalBorrowerName && !externalBorrowerOrg && !externalBorrowerPhone
            : !targetUserId && !!externalBorrowerName,
    { message: 'กรุณาระบุผู้ยืมภายในหรือชื่อผู้ยืมภายนอกให้ถูกต้อง' }
)

export type FastCounterLoanInput = z.infer<typeof fastCounterLoanSchema>

/**
 * Lookup equipment by code (scanned text or equipment_number or UUID)
 * Also fetches any currently active loan if borrowed.
 */
export async function lookupEquipmentByCode(rawCode: string) {
    const auth = await requireStaff()
    if (auth.error) return { error: auth.error }

    if (!rawCode || !rawCode.trim()) {
        return { error: 'กรุณาระบุรหัสอุปกรณ์' }
    }

    let cleanCode = rawCode.trim()

    // If scanned a URL (e.g. /eq/<id> or /equipment/<uuid>?mode=counter)
    const urlMatch = cleanCode.match(/\/(?:equipment|eq)\/([0-9a-fA-F-]{36})/)
    if (urlMatch && urlMatch[1]) {
        cleanCode = urlMatch[1]
    } else {
        const pathMatch = cleanCode.match(/\/(?:equipment|eq)\/([^\/\?#]+)/)
        if (pathMatch && pathMatch[1]) {
            cleanCode = decodeURIComponent(pathMatch[1])
        }
    }

    const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(cleanCode)

    const supabase = await createClient()

    let query = (supabase as any)
        .from('equipment')
        .select('*, equipment_types(id, name, icon)')

    if (isUuid) {
        query = query.eq('id', cleanCode)
    } else {
        // Match by equipment_number (exact or case-insensitive)
        const strippedNumber = cleanCode.replace(/^#/, '')
        query = query.or(`equipment_number.eq.${strippedNumber},equipment_number.ilike.${strippedNumber}`)
    }

    const { data: equipment, error } = await query.maybeSingle()

    if (error) {
        return { error: `ค้นหาอุปกรณ์ไม่สำเร็จ: ${error.message}` }
    }

    if (!equipment) {
        return { error: `ไม่พบอุปกรณ์ที่มีรหัส "${cleanCode}" ในระบบ` }
    }

    // Check if there is an active loan on this equipment
    const { data: activeLoan } = await (supabase as any)
        .from('loanRequests')
        .select('*, profiles!fk_loanrequests_profiles(id, first_name, last_name, email, phone_number, user_id, departments(name))')
        .eq('equipment_id', equipment.id)
        .eq('status', 'approved')
        .maybeSingle()

    return {
        success: true,
        equipment,
        activeLoan: activeLoan || null
    }
}

/**
 * Search internal profiles for fast counter selection
 */
export async function searchInternalProfiles(searchTerm: string) {
    const auth = await requireStaff()
    if (auth.error) return { error: auth.error }

    if (!searchTerm || searchTerm.trim().length < 2) return { profiles: [] }

    const term = searchTerm.trim()
    const supabase = await createClient()

    const { data, error } = await (supabase as any)
        .from('profiles')
        .select('id, first_name, last_name, email, phone_number, user_id, user_type, departments(name)')
        .eq('status', 'approved')
        .or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,email.ilike.%${term}%,user_id.ilike.%${term}%`)
        .limit(10)

    if (error) return { error: error.message }
    return { profiles: data || [] }
}

type CounterCheckout = {
    applied: boolean
    loan_id: string
    borrower_name: string
    borrower_org: string
    equipment_name: string
    equipment_number: string
    started_at: string
    due_at: string
}

/** Create an immediate on-site loan at the service counter. */
export async function createFastCounterLoanAction(input: FastCounterLoanInput) {
    const { user, profile, error: accessError } = await requireStaff()
    if (accessError || !user || !profile) {
        return { success: false, error: accessError || 'ไม่มีสิทธิ์ดำเนินการ' } as const
    }

    const parsed = fastCounterLoanSchema.safeParse(input)
    if (!parsed.success) {
        return { success: false, error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' } as const
    }
    const form = parsed.data

    try {
        const { data: checkout, error } = await createAdminClient().rpc('create_counter_loan_atomic', {
            p_request_id: form.requestId,
            p_actor_id: user.id,
            p_equipment_id: form.equipmentId,
            p_borrower_id: form.targetUserId ?? null,
            p_external_borrower_name: form.externalBorrowerName ?? null,
            p_external_borrower_org: form.externalBorrowerOrg ?? null,
            p_external_borrower_phone: form.externalBorrowerPhone ?? null,
            p_purpose: form.purpose,
            p_due_date: form.endDate,
            p_return_time: form.returnTime,
        }).single().overrideTypes<CounterCheckout, { merge: false }>()

        if (error || !checkout) {
            if (error?.details === 'COUNTER_TIME_CONFLICT') {
                const returnTime = form.returnTime.length === 5 ? `${form.returnTime}:00` : form.returnTime
                const conflict = await getBookingConflictDetails({
                    userId: form.targetUserId ?? user.id,
                    equipmentId: form.equipmentId,
                    startDate: new Date(),
                    endDate: new Date(`${form.endDate}T${returnTime}+07:00`),
                    bookingType: 'loan',
                    userRole: 'staff',
                })
                const equipmentLabel = conflict.equipment
                    ? `${conflict.equipment.name} (#${conflict.equipment.equipmentNumber})`
                    : 'รอตรวจสอบจากรายการอุปกรณ์'
                void sendDiscordNotification(
                    `⚠️ **ระงับการยืมทับซ้อนที่เคาน์เตอร์**\n📦 **อุปกรณ์:** ${equipmentLabel}`,
                    'maintenance'
                ).catch(() => {})
                return { success: false, error: conflict.formattedMessage || error.message } as const
            }
            if (error?.code === 'P0002') return { success: false, error: 'ไม่พบข้อมูลอุปกรณ์' } as const
            if (error?.code === '42501') return { success: false, error: 'ไม่มีสิทธิ์ดำเนินการ' } as const
            if (error?.code === 'PT409' || error?.code === '22023') {
                return { success: false, error: error.message } as const
            }
            console.error('[createFastCounterLoanAction] RPC failed', error?.code)
            return { success: false, error: 'สร้างรายการยืมไม่สำเร็จ กรุณาลองใหม่' } as const
        }

        revalidatePath('/equipment')
        revalidatePath('/staff/loans')
        revalidatePath('/staff/returns')
        revalidatePath('/staff/counter')

        if (checkout.applied) {
            const staffName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim() || 'เจ้าหน้าที่'
            await notifyAndLog({
                discordEmbed: {
                    title: '⚡ บันทึกการยืมด่วนหน้าเคาน์เตอร์สำเร็จ',
                    description: 'เจ้าหน้าที่ได้ทำการส่งมอบเครื่องและบันทึกการยืมด่วนหน้าเคาน์เตอร์เรียบร้อยแล้ว',
                    color: 0x3B82F6,
                    fields: [
                        { name: '👤 ผู้ยืม', value: `${checkout.borrower_name}\n(${checkout.borrower_org})`, inline: true },
                        { name: '📦 อุปกรณ์', value: `${checkout.equipment_name}\n(#${checkout.equipment_number})`, inline: true },
                        { name: '📅 กำหนดส่งคืน', value: `${formatThaiDate(checkout.due_at)}\nเวลา ${form.returnTime.slice(0, 5)} น.`, inline: true },
                        { name: '🎯 วัตถุประสงค์', value: form.purpose, inline: false },
                        { name: '👨‍💼 เจ้าหน้าที่ผู้ส่งมอบ', value: staffName, inline: true },
                    ],
                    timestamp: checkout.started_at,
                    footer: { text: 'ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์ • Counter Mode' },
                },
                discordType: 'loan',
            })
        }

        return {
            success: true,
            applied: checkout.applied,
            loanId: checkout.loan_id,
            equipmentName: checkout.equipment_name,
            equipmentNumber: checkout.equipment_number,
            borrowerName: checkout.borrower_name,
        } as const
    } catch {
        console.error('[createFastCounterLoanAction] Unexpected error')
        return { success: false, error: 'สร้างรายการยืมไม่สำเร็จ กรุณาลองใหม่' } as const
    }
}

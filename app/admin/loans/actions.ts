'use server'

import { createAdminClient } from '@/lib/supabase/server'
import { requireAdmin, requireStaff } from '@/lib/auth-guard'
import { revalidatePath } from 'next/cache'
import {
    bulkLoanActionSchema,
    processReturnSchema,
} from '@/lib/schemas/loanSchema'
import { notifyAndLog } from '@/lib/serverNotify'
import { formatThaiDate } from '@/lib/formatThaiDate'
import { getBookingConflictDetails } from '@/lib/domain'
import type { ReturnLoanResult } from '@/supabase/types'

// ─── Queries (used by Server Component) ──────────────────────────────────────

/**
 * ดึงคำขอยืมทั้งหมด (ทุกสถานะ) สำหรับ Server Component
 */
export async function getLoanRequests() {
    if ((await requireAdmin()).error) return []
    const adminClient = createAdminClient()
    // order by status first then created_at ─ matches idx_loan_requests_status_created
    // ดึง pending+approved (active) ก่อน แล้วตามด้วย rejected+returned (historical)
    const [activeRes, histRes] = await Promise.all([
        adminClient
            .from('loanRequests')
            .select('*, profiles!fk_loanrequests_profiles(first_name,last_name,email,avatar_url), equipment(id,name,equipment_number,images)')
            .in('status', ['pending', 'approved'])
            .order('created_at', { ascending: false })
            .limit(80),
        adminClient
            .from('loanRequests')
            .select('*, profiles!fk_loanrequests_profiles(first_name,last_name,email,avatar_url), equipment(id,name,equipment_number,images)')
            .in('status', ['rejected', 'returned'])
            .order('created_at', { ascending: false })
            .limit(70),
    ])

    if (activeRes.error) console.error('[getLoanRequests:active]', activeRes.error)
    if (histRes.error) console.error('[getLoanRequests:hist]', histRes.error)

    return [...(activeRes.data ?? []), ...(histRes.data ?? [])]
}

/**
 * ดึงเฉพาะรายการที่กำลังยืมอยู่ (status = approved) สำหรับ Server Component
 */
export async function getActiveLoans() {
    if ((await requireAdmin()).error) return []
    const adminClient = createAdminClient()
    // idx_loan_requests_approved partial index covers status='approved' + end_date sort
    const { data, error } = await adminClient
        .from('loanRequests')
        .select('*, profiles!fk_loanrequests_profiles(first_name,last_name,email,phone_number,avatar_url), equipment(id,name,equipment_number,images)')
        .eq('status', 'approved')
        .order('end_date', { ascending: true })
        .limit(200)

    if (error) {
        console.error('[getActiveLoans]', error)
        return []
    }
    return data ?? []
}

// ─── Mutations (Server Actions) ───────────────────────────────────────────────

export async function approveLoanRequests(loanIds: string[]) {
    console.log('[approveLoanRequests] Start for loanIds:', loanIds)
    // 1. Zod Validation
    const parsed = bulkLoanActionSchema.safeParse({ loanIds })
    if (!parsed.success) {
        console.log('[approveLoanRequests] Zod validation failed:', parsed.error)
        return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }
    }

    // 2. Auth Guard (ต้องการสิทธิ์ staff ขึ้นไป)
    const auth = await requireStaff()
    if (auth.error) {
        console.log('[approveLoanRequests] Auth error:', auth.error)
        return { error: auth.error }
    }
    console.log('[approveLoanRequests] Auth success:', auth.user?.id)

    const adminClient = createAdminClient()

    // 2.5 Concurrency & Conflict Check: Ensure all requested equipment is still 'ready' and has no reservation conflicts
    const { data: requestedLoans, error: checkError } = await adminClient
        .from('loanRequests')
        .select(`
            id,
            user_id,
            equipment_id,
            start_date,
            end_date,
            equipment:equipment_id(id, status, name)
        `)
        .in('id', parsed.data.loanIds)
        .eq('status', 'pending')

    if (checkError) {
        console.error('[approveLoanRequests] Concurrency check error:', checkError)
        return { error: checkError.message }
    }
    if (!requestedLoans?.length) return { error: 'ไม่พบคำขอที่ยังรออนุมัติ' }
    console.log('[approveLoanRequests] Concurrency check passed, found loans:', requestedLoans.length)

    const unavailableItems = requestedLoans?.filter((loan: any) => loan.equipment?.status !== 'ready')
    if (unavailableItems && unavailableItems.length > 0) {
        const names = unavailableItems.map((l: any) => l.equipment?.name).join(', ')
        console.log('[approveLoanRequests] Unavailable items found:', names)
        return { error: `ไม่สามารถอนุมัติได้: อุปกรณ์ต่อไปนี้ไม่ว่างแล้ว (${names})` }
    }

    // Check reservation/loan conflicts for each item
    for (const loan of (requestedLoans || [])) {
        if (loan.equipment_id && loan.start_date && loan.end_date) {
            const conflict = await getBookingConflictDetails({
                userId: loan.user_id,
                equipmentId: loan.equipment_id,
                startDate: new Date(loan.start_date),
                endDate: new Date(loan.end_date),
                bookingType: 'loan',
                excludeLoanId: loan.id,
                userRole: 'admin'
            })
            if (conflict.hasConflict) {
                const eqName = (loan as any).equipment?.name || 'อุปกรณ์'
                return { error: conflict.formattedMessage || `ไม่สามารถอนุมัติได้: ${eqName} ติดคิวจองล่วงหน้าของผู้อื่น` }
            }
        }
    }

    // Account approval remains a separate operation.
    const borrowerIds = Array.from(new Set(requestedLoans.map(loan => loan.user_id)))
    const { data: approvedBorrowers, error: borrowerError } = await adminClient
        .from('profiles')
        .select('id')
        .in('id', borrowerIds)
        .eq('status', 'approved')

    if (borrowerError || approvedBorrowers?.length !== borrowerIds.length) {
        return { error: 'กรุณาตรวจสอบว่าบัญชีผู้ยืมทั้งหมดได้รับการอนุมัติก่อนอนุมัติคำขอยืม' }
    }

    // 3. Update
    const { data: updatedLoans, error } = await adminClient
        .from('loanRequests')
        .update({ status: 'approved', approved_by: auth.user!.id })
        .in('id', requestedLoans.map(loan => loan.id))
        .eq('status', 'pending')
        .select(`
            id,
            user_id,
            start_date,
            end_date,
            equipment:equipment_id(name, equipment_number),
            profiles!fk_loanrequests_profiles(user_id, first_name, last_name)
        `)

    if (error) return { error: error.message }
    if (!updatedLoans?.length) return { error: 'คำขอถูกดำเนินการแล้ว กรุณาโหลดข้อมูลใหม่' }

    // 4. Get staff role for activity log
    const { data: staffProfile } = await adminClient
        .from('profiles')
        .select('role')
        .eq('id', auth.user!.id)
        .single()
    const staffRole = (staffProfile?.role as 'staff' | 'admin') ?? 'staff'

    // 5. Notify + Log for each approved loan (parallel per loan)
    if (updatedLoans && updatedLoans.length > 0) {
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')
        await Promise.allSettled(
            (updatedLoans as any[]).map(async (loan) => {
                const equipmentName = loan.equipment?.name || ''
                const equipmentNumber = loan.equipment?.equipment_number || ''
                const borrowerName = `${loan.profiles?.first_name || ''} ${loan.profiles?.last_name || ''}`.trim()
                const studentId = loan.profiles?.user_id

                await notifyAndLog({
                    eventKey: 'loan_approved',
                    discordMessage:
                        `✅ **อนุมัติคำขอยืม (Admin)**\n\n` +
                        `📦 **อุปกรณ์:** ${equipmentName} (${equipmentNumber})\n` +
                        `👤 **ผู้ยืม:** ${borrowerName}\n` +
                        `📅 **วันที่:** ${formatThaiDate(loan.start_date)} - ${formatThaiDate(loan.end_date)}\n` +
                        `👑 **อนุมัติโดย:** Admin\n` +
                        `🔗 [ดูรายการยืมของฉัน](${appUrl}/my-loans)`,
                    discordType: 'loan',
                    welpruUserIds: studentId ? [studentId] : [],
                    welpruVariables: { equipment: equipmentName, borrower: borrowerName },
                    welpruLink: `${appUrl}/my-loans`,
                    activity: {
                        staffId: auth.user!.id,
                        staffRole,
                        actionType: 'approve_loan',
                        targetType: 'loan',
                        targetId: loan.id,
                        targetUserId: loan.user_id,
                        isSelfAction: loan.user_id === auth.user!.id,
                        details: {
                            equipment_name: equipmentName,
                            equipment_number: equipmentNumber,
                        },
                    },
                })
            })
        )
    }

    revalidatePath('/admin/loans')
    return { success: true, count: updatedLoans.length, updatedIds: updatedLoans.map(loan => loan.id) }
}

/**
 * ปฏิเสธคำขอยืมหลายรายการพร้อมกัน (Bulk Reject)
 */
export async function rejectLoanRequests(loanIds: string[]) {
    // 1. Zod Validation
    const parsed = bulkLoanActionSchema.safeParse({ loanIds })
    if (!parsed.success) {
        return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }
    }

    // 2. Auth Guard
    const auth = await requireStaff()
    if (auth.error) return { error: auth.error }

    // 3. Update
    const adminClient = createAdminClient()
    const { data: updatedLoans, error } = await adminClient
        .from('loanRequests')
        .update({ status: 'rejected', approved_by: auth.user!.id })
        .in('id', parsed.data.loanIds)
        .eq('status', 'pending')
        .select(`
            id,
            user_id,
            equipment:equipment_id(name, equipment_number),
            profiles!fk_loanrequests_profiles(user_id, first_name, last_name)
        `)

    if (error) return { error: error.message }
    if (!updatedLoans?.length) return { error: 'ไม่พบคำขอที่ยังรอพิจารณา' }

    // 4. Get staff role
    const { data: staffProfile } = await adminClient
        .from('profiles')
        .select('role')
        .eq('id', auth.user!.id)
        .single()
    const staffRole = (staffProfile?.role as 'staff' | 'admin') ?? 'staff'

    // 5. Notify + Log for each rejected loan (parallel)
    if (updatedLoans && updatedLoans.length > 0) {
        await Promise.allSettled(
            (updatedLoans as any[]).map(async (loan) => {
                const equipmentName = loan.equipment?.name || ''
                const equipmentNumber = loan.equipment?.equipment_number || ''
                const borrowerName = `${loan.profiles?.first_name || ''} ${loan.profiles?.last_name || ''}`.trim()
                const studentId = loan.profiles?.user_id

                await notifyAndLog({
                    eventKey: 'loan_rejected',
                    discordMessage:
                        `❌ **ปฏิเสธคำขอยืม (Admin)**\n\n` +
                        `📦 **อุปกรณ์:** ${equipmentName} (${equipmentNumber})\n` +
                        `👤 **ผู้ยืม:** ${borrowerName}\n` +
                        `👑 **ดำเนินการโดย:** Admin`,
                    discordType: 'loan',
                    welpruUserIds: studentId ? [studentId] : [],
                    welpruVariables: { equipment: equipmentName, borrower: borrowerName },
                    activity: {
                        staffId: auth.user!.id,
                        staffRole,
                        actionType: 'reject_loan',
                        targetType: 'loan',
                        targetId: loan.id,
                        targetUserId: loan.user_id,
                        isSelfAction: loan.user_id === auth.user!.id,
                        details: {
                            equipment_name: equipmentName,
                            equipment_number: equipmentNumber,
                        },
                    },
                })
            })
        )
    }

    revalidatePath('/admin/loans')
    return { success: true, count: updatedLoans.length, updatedIds: updatedLoans.map(loan => loan.id) }
}

/** บันทึกการรับคืนอุปกรณ์และอัปเดตสถานะอุปกรณ์ในธุรกรรมเดียว */
export async function processReturn(
    loanId: string,
    equipmentId: string,
    condition: 'good' | 'damaged' | 'missing_parts',
    notes?: string
) {
    // 1. Zod Validation
    const parsed = processReturnSchema.safeParse({ loanId, equipmentId, condition, notes })
    if (!parsed.success) {
        return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }
    }

    const { user, profile, error: authError } = await requireStaff()
    if (authError || !user || !profile) return { error: authError || 'ไม่มีสิทธิ์ดำเนินการ' }

    const { data: loan, error } = await createAdminClient()
        .rpc('return_loan_atomic', {
            p_loan_id: parsed.data.loanId,
            p_equipment_id: parsed.data.equipmentId,
            p_condition: parsed.data.condition,
            p_notes: parsed.data.notes ?? null,
            p_source: 'admin',
            p_actor_id: user.id,
        })
        .single()
        .overrideTypes<ReturnLoanResult, { merge: false }>()

    if (error || !loan) {
        if (error?.code === 'P0002') return { error: 'ไม่พบข้อมูลการยืม' }
        if (error?.code === '42501') return { error: 'ไม่มีสิทธิ์ดำเนินการ' }
        if (error?.code === 'PT409') return { error: error.message }
        console.error('[processReturn] RPC failed', error?.code)
        return { error: 'เกิดข้อผิดพลาดในการดำเนินการ' }
    }

    revalidatePath('/admin/loans')
    revalidatePath('/admin')

    return { success: true, condition: loan.return_condition }
}

'use server'

import { createAdminClient, createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { requireStaff } from '@/lib/auth-guard'
import type { ReturnLoanResult } from '@/supabase/types'
import { z } from 'zod'
import { parseStaffReturnCode, selectStaffReturnMatches, staffReturnCodePattern, type StaffReturnLoan } from '@/lib/staff-return-lookup'

const returnLoanSchema = z.object({
    loanId: z.string().uuid(),
    equipmentId: z.string().uuid(),
    condition: z.enum(['good', 'damaged', 'lost', 'missing_parts']),
    notes: z.string().optional()
})

export async function lookupStaffReturnLoan(rawCode: string, allowPartial = false) {
    const code = parseStaffReturnCode(rawCode)
    if (!code) return { kind: 'error', message: 'กรุณาระบุหมายเลขอุปกรณ์ที่ถูกต้อง' } as const

    const { error: authError } = await requireStaff()
    if (authError) return { kind: 'error', message: authError } as const

    try {
        const supabase = await createClient()
        const queryLoans = (exact: boolean) => {
            const query = supabase
                .from('loanRequests')
                .select('id,end_date,reason,equipment!inner(id,equipment_number,name),profiles!fk_loanrequests_profiles(first_name,last_name)')
                .eq('status', 'approved')
            const matched = code.isId
                ? query.eq('equipment_id', code.value)
                : query.filter('equipment.equipment_number', 'imatch', staffReturnCodePattern(code.value, exact))
            return matched.order('end_date').order('id').limit(exact ? 2 : 8)
                .overrideTypes<StaffReturnLoan[], { merge: false }>()
        }

        const { data, error } = await queryLoans(true)
        if (error) throw error
        const exactMatch = selectStaffReturnMatches(data ?? [], true)
        if (exactMatch.kind !== 'empty' || !allowPartial || code.isId || code.value.length < 2) return exactMatch

        const { data: candidates, error: partialError } = await queryLoans(false)
        if (partialError) throw partialError
        return selectStaffReturnMatches(candidates ?? [], false)
    } catch {
        return { kind: 'error', message: 'ค้นหารายการยืมไม่สำเร็จ กรุณาลองใหม่' } as const
    }
}

export async function returnLoan(formData: {
    loanId: string
    equipmentId: string
    condition: 'good' | 'damaged' | 'lost' | 'missing_parts'
    notes?: string
}): Promise<{ success: true; applied: boolean; condition: string | null } | { success: false; error: string }> {
    // 1. Validate Input
    const parsed = returnLoanSchema.safeParse(formData)
    if (!parsed.success) {
        return { success: false, error: 'ข้อมูลไม่ถูกต้อง' }
    }
    const { loanId, equipmentId, condition, notes } = parsed.data

    // 2. Auth Guard
    const { user, profile, error: authError } = await requireStaff()
    if (authError || !user || !profile) {
        return { success: false, error: authError || 'Unauthorized: Staff access required' }
    }

    try {
        const { data: loan, error } = await createAdminClient()
            .rpc('return_loan_atomic', {
                p_loan_id: loanId,
                p_equipment_id: equipmentId,
                p_condition: condition,
                p_notes: notes || null,
                p_source: 'staff',
                p_actor_id: user.id,
            })
            .single()
            .overrideTypes<ReturnLoanResult, { merge: false }>()

        if (error || !loan) {
            if (error?.code === 'P0002') return { success: false, error: 'ไม่พบข้อมูลการยืม' }
            if (error?.code === '42501') return { success: false, error: 'ไม่มีสิทธิ์ดำเนินการ' }
            if (error?.code === 'PT409') return { success: false, error: error.message }
            console.error('[returnLoan] RPC failed', error?.code)
            return { success: false, error: 'เกิดข้อผิดพลาดในการดำเนินการ' }
        }

        revalidatePath('/staff/returns')
        revalidatePath('/staff/dashboard')
        revalidatePath('/my-loans')

        return { success: true, applied: loan.applied, condition: loan.return_condition }
    } catch {
        console.error('[returnLoan] Unexpected error')
        return { success: false, error: 'เกิดข้อผิดพลาดในการดำเนินการ' }
    }
}

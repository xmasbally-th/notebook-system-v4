'use server'

import { recordReturn } from '@/lib/loans/return'
import { requireStaff } from '@/lib/auth-guard'
import type { StaffReturnInput } from '@/lib/schemas/loanSchema'
import { parseEquipmentCode, equipmentNumberPattern } from '@/lib/qr-scan-resolver'
import { selectStaffReturnMatches, type StaffReturnLoan } from '@/lib/staff-return-lookup'

export async function lookupStaffReturnLoan(rawCode: string, allowPartial = false) {
    const code = parseEquipmentCode(rawCode)
    if (!code) return { kind: 'error', message: 'กรุณาระบุหมายเลขอุปกรณ์ที่ถูกต้อง' } as const

    const { error: authError, supabase } = await requireStaff()
    if (!supabase) return { kind: 'error', message: authError } as const

    try {
        const queryLoans = (exact: boolean) => {
            const query = supabase
                .from('loanRequests')
                .select('id,end_date,reason,equipment!inner(id,equipment_number,name),profiles!fk_loanrequests_profiles(first_name,last_name)')
                .eq('status', 'approved')
            const matched = code.isId
                ? query.eq('equipment_id', code.value)
                : query.filter('equipment.equipment_number', 'imatch', equipmentNumberPattern(code.value, exact))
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

export async function returnLoan(formData: StaffReturnInput) {
    return recordReturn('staff', formData)
}

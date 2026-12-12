import { scheduleOutboxDelivery } from '@/lib/cron/outbox'
import { refreshLoans } from './refresh'
import { requireStaff } from '@/lib/auth-guard'
import { createAdminClient } from '@/lib/supabase/server'
import { processReturnSchema, staffReturnSchema } from '@/lib/schemas/loanSchema'
import type { ReturnLoanResult } from '@/supabase/types'

const failure = (error: string) => ({ success: false, error } as const)

export async function recordReturn(source: 'staff' | 'admin', input: unknown) {
    const schema = source === 'staff' ? staffReturnSchema : processReturnSchema
    const parsed = schema.safeParse(input)
    if (!parsed.success) return failure(parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง')

    const { user, error: authError } = await requireStaff()
    if (!user) return failure(authError)
    const { loanId, equipmentId, condition, notes } = parsed.data

    try {
        const { data: loan, error } = await createAdminClient()
            .rpc('return_loan_atomic', {
                p_loan_id: loanId,
                p_equipment_id: equipmentId,
                p_condition: condition,
                p_notes: notes || null,
                p_source: source,
                p_actor_id: user.id,
            })
            .single()
            .overrideTypes<ReturnLoanResult, { merge: false }>()

        if (error || !loan) {
            if (error?.code === 'P0002') return failure('ไม่พบข้อมูลการยืม')
            if (error?.code === '42501') return failure('ไม่มีสิทธิ์ดำเนินการ')
            if (error?.code === 'PT409') return failure(error.message)
            console.error('[recordReturn] RPC failed', error?.code)
            return failure('เกิดข้อผิดพลาดในการดำเนินการ')
        }

        if (loan.applied) scheduleOutboxDelivery()
        refreshLoans()
        return { success: true, applied: loan.applied, condition: loan.return_condition } as const
    } catch {
        console.error('[recordReturn] Unexpected error')
        return failure('เกิดข้อผิดพลาดในการดำเนินการ')
    }
}

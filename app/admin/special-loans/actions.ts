'use server'

import { requireAdmin } from '@/lib/auth-guard'
import { createSpecialLoanSchema, type CreateSpecialLoanInput } from '@/lib/schemas/specialLoanSchema'
import { uuidSchema } from '@/lib/schemas/commonSchema'
import { notifyAndLog } from '@/lib/serverNotify'
import { createAdminClient } from '@/lib/supabase/server'

type CreateSpecialLoanResult = {
    applied: boolean
    loan_id: string
    borrower_id: string | null
    borrower_name: string
    equipment_type_name: string
    equipment_numbers: string[]
    quantity: number
    loan_date: string
    return_date: string
    purpose: string
}

function mutationError(error: { code: string; message: string } | null, defaultMessage: string) {
    switch (error?.code) {
        case '42501': return 'ต้องเข้าสู่ระบบด้วย Admin'
        case 'P0002': return 'ไม่พบข้อมูลการยืมพิเศษ'
        case 'PT409': return error.message
        default: return defaultMessage
    }
}

export async function createSpecialLoan(
    input: CreateSpecialLoanInput
): Promise<{ success: boolean; error?: string; id?: string }> {
    const parsed = createSpecialLoanSchema.safeParse(input)
    if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message || 'ข้อมูลยืมพิเศษไม่ถูกต้อง' }

    const { user, error: authError } = await requireAdmin()
    if (authError || !user) return { success: false, error: authError || 'ต้องเข้าสู่ระบบด้วย Admin' }

    const form = parsed.data
    const failureMessage = 'ไม่สามารถสร้างยืมพิเศษได้'
    try {
        const { data: loan, error } = await createAdminClient()
            .rpc('create_special_loan_atomic', {
                p_request_id: form.requestId,
                p_actor_id: user.id,
                p_borrower_id: form.borrowerId ?? null,
                p_external_borrower_name: form.externalBorrowerName ?? null,
                p_external_borrower_org: form.externalBorrowerOrg ?? null,
                p_external_borrower_phone: form.externalBorrowerPhone ?? null,
                p_equipment_type_id: form.equipmentTypeId,
                p_quantity: form.quantity,
                p_equipment_ids: form.equipmentIds,
                p_loan_date: form.loanDate,
                p_return_date: form.returnDate,
                p_purpose: form.purpose,
                p_notes: form.notes ?? null,
            })
            .single()
            .overrideTypes<CreateSpecialLoanResult, { merge: false }>()

        if (error || !loan) {
            if (error?.code === '22023') return { success: false, error: error.message }
            console.error('[createSpecialLoan] RPC failed', error?.code)
            return { success: false, error: mutationError(error, failureMessage) }
        }

        if (loan.applied) {
            await notifyAndLog({
                eventKey: 'special_loan_created',
                discordMessage:
                    `📦 **ยืมพิเศษ — สร้างใหม่**\n\n` +
                    `👤 **ผู้ยืม:** ${loan.borrower_name}\n` +
                    `📦 **อุปกรณ์:** ${loan.equipment_type_name} (จำนวน ${loan.quantity})\n` +
                    `🔢 **รหัส:** ${loan.equipment_numbers.join(', ')}\n` +
                    `📅 **ยืม:** ${loan.loan_date} → ${loan.return_date}\n` +
                    `📝 **วัตถุประสงค์:** ${loan.purpose}`,
                discordType: 'loan',
                activity: {
                    staffId: user.id,
                    staffRole: 'admin',
                    actionType: 'create_special_loan',
                    targetType: 'special_loan',
                    targetId: loan.loan_id,
                    targetUserId: loan.borrower_id,
                    details: {
                        equipment_type: loan.equipment_type_name,
                        quantity: loan.quantity,
                        loan_date: loan.loan_date,
                        return_date: loan.return_date,
                    },
                },
            })
        }

        return { success: true, id: loan.loan_id }
    } catch {
        console.error('[createSpecialLoan] Unexpected error')
        return { success: false, error: failureMessage }
    }
}

async function transitionSpecialLoan(
    id: string,
    status: 'returned' | 'cancelled'
): Promise<{ success: boolean; error?: string }> {
    const parsed = uuidSchema.safeParse(id)
    if (!parsed.success) return { success: false, error: 'รหัสรายการยืมพิเศษไม่ถูกต้อง' }

    const { user, error: authError } = await requireAdmin()
    if (authError || !user) return { success: false, error: authError || 'ต้องเข้าสู่ระบบด้วย Admin' }

    const returning = status === 'returned'
    const failureMessage = returning ? 'ไม่สามารถบันทึกการคืนได้' : 'ไม่สามารถยกเลิกได้'
    try {
        const { data: applied, error } = await createAdminClient()
            .rpc('transition_special_loan_atomic', {
                p_loan_id: parsed.data,
                p_actor_id: user.id,
                p_status: status,
            })
            .overrideTypes<boolean, { merge: false }>()

        if (error || typeof applied !== 'boolean') {
            console.error('[transitionSpecialLoan] RPC failed', error?.code)
            return { success: false, error: mutationError(error, failureMessage) }
        }

        if (applied) {
            await notifyAndLog({
                eventKey: returning ? 'special_loan_completed' : 'special_loan_cancelled',
                discordMessage:
                    (returning ? '✅ **ยืมพิเศษ — คืนเรียบร้อย**' : '🟡 **ยืมพิเศษ — ยกเลิก**') +
                    `\n\n🆔 ID: ${parsed.data}`,
                discordType: 'loan',
                activity: {
                    staffId: user.id,
                    staffRole: 'admin',
                    actionType: returning ? 'complete_special_loan' : 'cancel_special_loan',
                    targetType: 'special_loan',
                    targetId: parsed.data,
                },
            })
        }

        return { success: true }
    } catch {
        console.error('[transitionSpecialLoan] Unexpected error')
        return { success: false, error: failureMessage }
    }
}

export async function completeSpecialLoan(id: string) {
    return transitionSpecialLoan(id, 'returned')
}

export async function cancelSpecialLoan(id: string) {
    return transitionSpecialLoan(id, 'cancelled')
}

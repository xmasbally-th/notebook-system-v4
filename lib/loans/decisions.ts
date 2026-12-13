import { after } from 'next/server'
import { refreshLoans } from './refresh'
import { requireStaff } from '@/lib/auth-guard'
import { bulkLoanActionSchema, bulkRejectLoanSchema } from '@/lib/schemas/loanSchema'
import type { Database } from '@/supabase/types'
import { notifyLoanDecision } from './notify-decision'

type Decision = 'approved' | 'rejected'
type Operator = Extract<Awaited<ReturnType<typeof requireStaff>>, { error: null }>
type DecisionRpc = Database['public']['Functions']['decide_pending_loans']
const stale = 'คำขอนี้ถูกดำเนินการแล้ว กรุณาโหลดข้อมูลใหม่'
const failed = 'ไม่สามารถบันทึกผลคำขอยืมได้ กรุณาลองใหม่'

async function commitDecision(auth: Operator, args: DecisionRpc['Args']) {
    const { data, error } = await auth.supabase.rpc('decide_pending_loans', args)
        .overrideTypes<DecisionRpc['Returns'], { merge: false }>()
    if (error) {
        if (error.code === 'PT409') return { error: error.message }
        if (error.message.startsWith('OVERLAP_LOAN:')) return { error: 'ช่วงเวลาที่เลือกซ้อนทับกับการจองหรือยืมอื่น' }
        console.error('[decideLoans] RPC failed', error.code)
        return { error: failed }
    }
    if (!Array.isArray(data) || !data.length) return { error: stale }

    // Commit and audit are already durable. Keep provider latency out of the handoff.
    const notify = async () => {
        const results = await Promise.allSettled(data.map(loan =>
            notifyLoanDecision(loan, auth.profile.role, args.p_decision, args.p_reason ?? undefined)
        ))
        if (results.some(item => item.status === 'rejected')) console.error('[decideLoans] Notification failed')
    }
    try {
        after(notify)
    } catch {
        await notify()
    }
    return { success: true, count: data.length, updatedIds: data.map(loan => loan.loan_id) } as const
}

// Admin selection is a single transaction. Stale IDs are excluded by the database.
export async function decideAdminLoans(loanIds: string[], decision: Decision, reason?: string) {
    const parsed = bulkLoanActionSchema.safeParse({ loanIds, reason })
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message } as const
    const auth = await requireStaff()
    if (!auth.profile) return { success: false, error: auth.error } as const

    const result = await commitDecision(auth, {
        p_source: 'admin', p_loan_ids: parsed.data.loanIds, p_decision: decision, p_reason: parsed.data.reason || null,
    })
    if (!result.success) return { success: false, error: result.error } as const
    refreshLoans()
    return result
}

// The staff desk shows a result for each ID, even when another request fails.
export async function decideStaffLoans(loanIds: string[], decision: Decision, reason?: string) {
    const results: { id: string; success: boolean; error?: string }[] = []
    if (!Array.isArray(loanIds) || !loanIds.length) {
        return { success: false, successCount: 0, failedCount: 0, results }
    }
    const schema = decision === 'rejected' ? bulkRejectLoanSchema : bulkLoanActionSchema
    const auth = await requireStaff()
    for (const id of loanIds) {
        const parsed = schema.safeParse({ loanIds: [id], reason })
        if (!parsed.success || !auth.profile) {
            const error = parsed.success ? auth.error : parsed.error.issues[0].message
            results.push({ id, success: false, error: error || failed })
            continue
        }
        const { error } = await commitDecision(auth, {
            p_source: 'staff', p_loan_ids: [id], p_decision: decision, p_reason: parsed.data.reason || null,
        })
        results.push({ id, success: !error, error })
    }
    const successCount = results.filter(item => item.success).length
    if (successCount) refreshLoans()
    return { success: successCount === results.length, successCount, failedCount: results.length - successCount, results }
}

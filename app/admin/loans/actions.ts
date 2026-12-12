'use server'

import { createAdminClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth-guard'
import { decideAdminLoans } from '@/lib/loans/decisions'
import { recordReturn } from '@/lib/loans/return'
import type { AdminReturnCondition } from '@/lib/schemas/loanSchema'

// ─── Queries (used by Server Component) ──────────────────────────────────────

/**
 * ดึงคำขอยืมทั้งหมด (ทุกสถานะ) สำหรับ Server Component
 */
export async function getLoanRequests() {
    if ((await requireAdmin()).error) return []
    const adminClient = createAdminClient()
    const query = (statuses: string[], limit: number) => adminClient
        .from('loanRequests')
        .select('*, profiles!fk_loanrequests_profiles(first_name,last_name,email,avatar_url), equipment(id,name,equipment_number,images)')
        .in('status', statuses)
        .order('created_at', { ascending: false })
        .limit(limit)

    const [activeRes, histRes] = await Promise.all([
        query(['pending', 'approved'], 80),
        query(['rejected', 'returned'], 70),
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
    return decideAdminLoans(loanIds, 'approved')
}

export async function rejectLoanRequests(loanIds: string[], reason?: string) {
    return decideAdminLoans(loanIds, 'rejected', reason)
}

export async function processReturn(
    loanId: string, equipmentId: string, condition: AdminReturnCondition, notes?: string
) {
    const result = await recordReturn('admin', { loanId, equipmentId, condition, notes })
    return result.success ? { success: true, condition: result.condition } : { error: result.error }
}

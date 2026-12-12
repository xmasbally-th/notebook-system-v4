'use server'

import { decideStaffLoans } from '@/lib/loans/decisions'

export async function approveLoan(loanId: string) {
    const { results: [result] } = await decideStaffLoans([loanId], 'approved')
    return result.success ? { success: true } : { success: false, error: result.error }
}

export async function rejectLoan(loanId: string, reason: string) {
    const { results: [result] } = await decideStaffLoans([loanId], 'rejected', reason)
    return result.success ? { success: true } : { success: false, error: result.error }
}

export async function bulkApproveLoans(loanIds: string[]) {
    return decideStaffLoans(loanIds, 'approved')
}

export async function bulkRejectLoans(loanIds: string[], reason: string) {
    return decideStaffLoans(loanIds, 'rejected', reason)
}

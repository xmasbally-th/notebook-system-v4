import { getAppUrl } from '@/lib/app-url'
import { formatBangkokDate } from '@/lib/domain/loan-deadline'
import { notifyAndLog } from '@/lib/serverNotify'
import type { LoanDecisionResult } from '@/supabase/types'

// The database has already written the audit. Only committed changes reach this function.
export function notifyLoanDecision(
    loan: LoanDecisionResult, role: 'admin' | 'staff', decision: 'approved' | 'rejected', reason?: string
) {
    const approved = decision === 'approved'
    const equipment = loan.equipment_name || 'ไม่ทราบชื่อ'
    const borrower = `${loan.borrower_first_name || ''} ${loan.borrower_last_name || ''}`.trim() || 'ไม่ทราบชื่อ'
    const link = `${getAppUrl()}/my-loans`
    const detail = approved
        ? `📅 **วันที่:** ${formatBangkokDate(loan.start_date)} - ${formatBangkokDate(loan.end_date)}`
        : reason && `💬 **เหตุผล:** ${reason}`

    return notifyAndLog({
        eventKey: approved ? 'loan_approved' : 'loan_rejected',
        discordMessage: [
            approved ? '✅ **อนุมัติคำขอยืม**\n' : '❌ **คำขอยืมถูกปฏิเสธ**\n',
            `📦 **อุปกรณ์:** ${equipment} (${loan.equipment_number || '-'})`,
            `👤 **ผู้ยืม:** ${borrower}`,
            detail,
            `👮 **ดำเนินการโดย:** ${role === 'admin' ? 'Admin' : 'Staff'}`,
            `🔗 [ดูรายการยืมของฉัน](${link})`,
        ].filter(Boolean).join('\n'),
        discordType: 'loan',
        welpruUserIds: loan.borrower_notification_id ? [loan.borrower_notification_id] : [],
        welpruVariables: reason ? { equipment, borrower, reason } : { equipment, borrower },
        welpruLink: link,
    })
}

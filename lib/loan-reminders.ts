import type { createAdminClient } from '@/lib/supabase/server'

type LoanReminderSnapshot = {
    id: string
    user_id: string
    end_date: string
    return_time: string | null
    last_reminder_at: string | null
}

export async function recordLoanReminder(
    client: Pick<ReturnType<typeof createAdminClient>, 'from'>,
    loan: LoanReminderSnapshot,
    now: Date,
    notification: { type: 'loan_overdue' | 'loan_due_soon'; title: string; message: string },
): Promise<boolean> {
    if (loan.last_reminder_at && new Date(loan.last_reminder_at).getTime() >= now.getTime()) return false

    const claimedAt = now.toISOString()
    const query = client.from('loanRequests')
        .update({ last_reminder_at: claimedAt })
        .eq('id', loan.id)
        .eq('status', 'approved')
        .eq('end_date', loan.end_date)

    if (loan.return_time === null) query.is('return_time', null)
    else query.eq('return_time', loan.return_time)

    if (loan.last_reminder_at === null) query.is('last_reminder_at', null)
    else query.eq('last_reminder_at', loan.last_reminder_at)

    const { data, error } = await query.select('id').maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return false

    const { error: notificationError } = await client.from('notifications').insert({
        ...notification,
        user_id: loan.user_id,
        related_entity_id: loan.id,
    })
    if (!notificationError) return true

    // A SQLSTATE confirms the insert was rejected. A transport failure may hide a committed row.
    if (/^[0-9A-Z]{5}$/.test(notificationError.code)) {
        const { error: recoveryError } = await client.from('loanRequests')
            .update({ last_reminder_at: loan.last_reminder_at })
            .eq('id', loan.id)
            .eq('status', 'approved')
            .eq('last_reminder_at', claimedAt)
        if (recoveryError) throw new Error(`${notificationError.message}; reminder claim recovery failed: ${recoveryError.message}`)
    }
    throw new Error(notificationError.message)
}

const BANGKOK_TIME_ZONE = 'Asia/Bangkok'
const DEFAULT_RETURN_TIME = '17:00'
const DAY_MS = 24 * 60 * 60 * 1000

const bangkokCalendar = new Intl.DateTimeFormat('en-CA', {
    timeZone: BANGKOK_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
})
const thaiCalendar = new Intl.DateTimeFormat('th-TH', {
    timeZone: BANGKOK_TIME_ZONE, year: 'numeric', month: 'short', day: 'numeric',
})

export function getBangkokDateStr(dateInput: string | Date): string {
    const date = new Date(dateInput)
    if (!Number.isFinite(date.getTime())) return ''

    const parts = Object.fromEntries(bangkokCalendar.formatToParts(date).map(({ type, value }) => [type, value]))
    return `${parts.year}-${parts.month}-${parts.day}`
}

export function formatBangkokDate(dateInput: string | Date): string {
    const date = new Date(dateInput)
    return Number.isFinite(date.getTime()) ? thaiCalendar.format(date) : '-'
}

export function formatLoanReturnTime(returnTime?: string | null): string {
    return (returnTime || DEFAULT_RETURN_TIME).slice(0, 5)
}

export function computeBangkokDeadline(endDate: string | Date, returnTime?: string | null): Date {
    const day = getBangkokDateStr(endDate)
    return new Date(`${day}T${returnTime || DEFAULT_RETURN_TIME}+07:00`)
}

export function getLoanDaysOverdue(loan: { end_date: string; return_time?: string | null }, now = new Date()): number {
    const elapsed = now.getTime() - computeBangkokDeadline(loan.end_date, loan.return_time).getTime()
    return elapsed > 0 ? Math.max(1, Math.floor(elapsed / DAY_MS)) : 0
}

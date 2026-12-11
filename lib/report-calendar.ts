import { getBangkokDateStr } from './domain/loan-deadline'

export { getBangkokDateStr as reportDateKey }

export function reportDateBoundary(day: string, end = false): Date {
    return new Date(`${day}T${end ? '23:59:59.999' : '00:00:00'}+07:00`)
}

export function formatReportDate(value: Date | string, short = false): string {
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return '-'
    return date.toLocaleDateString('th-TH', {
        timeZone: 'Asia/Bangkok', day: 'numeric', month: short ? 'short' : '2-digit',
        year: short ? '2-digit' : 'numeric',
    })
}

export function formatReportDateTime(value: Date | string): string {
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return '-'
    return date.toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'short', timeStyle: 'short' })
}

const dayMs = 86_400_000

export function recentReportRange(days: number, now = new Date()) {
    const day = getBangkokDateStr(now)
    const today = reportDateBoundary(day)
    return { from: new Date(today.getTime() - (days - 1) * dayMs), to: reportDateBoundary(day, true) }
}

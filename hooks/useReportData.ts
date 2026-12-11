'use client'

import { reportDateBoundary, reportDateKey } from '@/lib/report-calendar'
import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { getSupabaseCredentials } from '@/lib/supabase-helpers'
import { fetchReportRows } from '@/lib/report-pagination'
import { observeReportSession, type ReportSession } from '@/lib/report-session'
import { supabase } from '@/lib/supabase/client'
import {
    calculateLoanStats,
    calculateReservationStats,
    calculateEquipmentStats,
    calculatePopularEquipment,
    calculateEquipmentUsageMap,
    formatOverdueItems,
    calculateUserStats,
    processStaffActivityLog,
    calculateMonthlyStats,
    getDueDate
} from '@/lib/reportDataProcessors'

async function getReportCredentials(session: ReportSession | null) {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key || !session) {
        throw new Error('Missing credentials')
    }
    const token = await session.readToken()
    session.signal.throwIfAborted()

    const headers = {
        'apikey': key,
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
    }

    return { url, headers }
}

async function fetchSupabase<T extends unknown[]>(session: ReportSession | null, endpoint: string): Promise<T> {
    const { url, headers } = await getReportCredentials(session)
    return fetchReportRows<T>(url, endpoint, headers, session?.signal)
}

// Type exports
export interface DateRange {
    from: Date
    to: Date
}

export interface LoanStats {
    total: number
    pending: number
    approved: number
    returned: number
    rejected: number
    overdue: number
}

export interface ReservationStats {
    total: number
    pending: number
    approved: number
    completed: number
    cancelled: number
    rejected: number
}

export interface EquipmentStats {
    total: number
    ready: number
    borrowed: number
    maintenance: number
}

export interface EquipmentType {
    id: string
    name: string
    icon: string
}

export interface Equipment {
    id: string
    name: string
    equipment_number: string
    status: string
    equipment_type_id: string
    images: string[]
    brand?: string
    model?: string
}

export interface PopularEquipment {
    id: string
    name: string
    equipment_number: string
    loan_count: number
    returned_count: number
    reservation_count: number
    total_usage: number
}

export interface OverdueItem {
    id: string
    user_name: string
    user_email: string
    equipment_name: string
    equipment_number: string
    end_date: string
    days_overdue: number
}

export interface UserStats {
    id: string
    email: string
    first_name: string
    last_name: string
    avatar_url?: string | null
    department: string
    user_type: string
    loan_count: number
    reservation_count: number
    total_activity: number
    overdue_count: number
}

export interface StaffActivityItem {
    id: string
    staff_id: string
    staff_name: string
    staff_role: string
    staff_avatar?: string | null
    action_type: string
    target_type: string
    target_id: string
    created_at: string
    details: Record<string, any>
}

export interface StaffActivityStats {
    total: number
    byActionType: { name: string; count: number }[]
    byStaff: { name: string; approve: number; reject: number; return: number; avatar?: string | null }[]
    recentActivities: StaffActivityItem[]
    dailyActivity: { date: string; count: number }[]
}

export interface MonthlyStatsDetail {
    id: string
    type: 'loan' | 'reservation'
    date: string
    user_name: string
    department: string
    equipment_name: string
    equipment_number: string
    status: string
}

export interface MonthlyStats {
    month: string
    monthKey: string
    loans: number
    reservations: number
    returned: number
    overdue: number
    equipmentTypeUsage: { name: string; icon: string; count: number }[]
    popularEquipment: { id: string; name: string; equipment_number: string; count: number }[]
    departmentUsage: { department: string; count: number }[]
    details: MonthlyStatsDetail[]
}

export interface SpecialLoanItem {
    id: string
    borrower_id: string | null
    borrower_name: string
    borrower_department: string | null
    external_borrower_org: string | null
    equipment_type_name: string
    quantity: number
    equipment_numbers: string[]
    loan_date: string
    return_date: string
    purpose: string
    status: 'active' | 'returned' | 'cancelled'
    returned_at: string | null
    created_at: string
}

export interface SpecialLoanStats {
    total: number
    active: number
    returned: number
    cancelled: number
    totalEquipment: number
    items: SpecialLoanItem[]
}

export interface BorrowedEquipmentInfo {
    loanId: string
    borrowerId: string
    borrowerName: string
    borrowerEmail?: string
    borrowerDepartment?: string
    borrowerAvatar?: string | null
    startDate?: string | null
    endDate: string
    returnTime?: string | null
    purpose?: string | null
}

export interface ReportData {
    loanStats: LoanStats
    reservationStats: ReservationStats
    equipmentStats: EquipmentStats
    popularEquipment: PopularEquipment[]
    overdueItems: OverdueItem[]
    todayLoans: number
    userStats: UserStats[]
    departments: string[]
    departmentStats: { department: string; loans: number; reservations: number; total: number }[]
    staffActivity: StaffActivityStats
    monthlyStats: MonthlyStats[]
    equipmentTypes: EquipmentType[]
    allEquipment: Equipment[]
    borrowedEquipmentIds: Set<string>
    borrowedEquipmentMap: Record<string, BorrowedEquipmentInfo>
    equipmentUsageMap: Record<string, { loan_count: number; returned_count: number }>
    specialLoanStats: SpecialLoanStats
}

export interface ReportOverview {
    loanStats: LoanStats
    reservationStats: ReservationStats
    equipmentStats: EquipmentStats
    todayLoans: number
    popularEquipment: PopularEquipment[]
    departmentStats: ReportData['departmentStats']
    specialLoanSummary: Omit<SpecialLoanStats, 'items'> & {
        latestActive: Pick<SpecialLoanItem, 'id' | 'borrower_name' | 'equipment_type_name' | 'quantity' | 'purpose'> | null
    }
}

// The named projections match the additive overview RPC. Raw report data uses
// the separate paginated queries below.
interface OverviewRow {
    loan_stats: LoanStats
    reservation_stats: ReservationStats
    equipment_stats: EquipmentStats
    today_loans: number
    popular_equipment: PopularEquipment[]
    department_stats: ReportOverview['departmentStats']
    special_loan_summary: ReportOverview['specialLoanSummary']
}

async function fetchOverview(session: ReportSession | null, from: string, to: string): Promise<ReportOverview> {
    const { url, headers } = await getReportCredentials(session)
    const response = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/get_admin_report_overview`, {
        method: 'POST',
        headers: { ...headers, Accept: 'application/vnd.pgrst.object+json' },
        body: JSON.stringify({ p_from: from, p_to: to, p_now: new Date().toISOString() }),
        signal: session?.signal
    })
    if (!response.ok) throw new Error('โหลดข้อมูลภาพรวมรายงานไม่สำเร็จ')

    const row: OverviewRow = await response.json()
    return {
        loanStats: row.loan_stats,
        reservationStats: row.reservation_stats,
        equipmentStats: row.equipment_stats,
        todayLoans: row.today_loans,
        popularEquipment: row.popular_equipment,
        departmentStats: row.department_stats,
        specialLoanSummary: row.special_loan_summary
    }
}

function reportDetailQueries(session: ReportSession | null, from: string, to: string) {
    const filter = `created_at=gte.${from}&created_at=lte.${to}`
    const detailQuery = (parts: string[], endpoint: string, staleTime = 60000) => ({
        queryKey: [...(session?.queryKey ?? ['admin-report', 0]), ...parts],
        staleTime,
        queryFn: () => fetchSupabase<any[]>(session, endpoint)
    })
    return {
        loans: detailQuery(['report-loans', from, to], `loanRequests?select=id,status,created_at,start_date,end_date,return_time,returned_at,user_id,equipment_id&${filter}`),
        reservations: detailQuery(['report-reservations', from, to], `reservations?select=id,status,created_at,user_id,equipment_id&${filter}`),
        equipment: detailQuery(['report-equipment'], 'equipment?select=id,name,equipment_number,status,equipment_type_id,brand,model', 5 * 60000),
        overdue: detailQuery(['report-overdue-raw'], 'loanRequests?select=id,created_at,start_date,end_date,return_time,user_id,equipment_id,profiles!fk_loanrequests_profiles(first_name,last_name,email,avatar_url,department:departments(name)),equipment:equipment_id(name,equipment_number)&status=eq.approved'),
        profiles: detailQuery(['report-profiles'], 'profiles?status=eq.approved&select=id,email,first_name,last_name,avatar_url,department:departments(name),role,status', 5 * 60000),
        equipmentTypes: detailQuery(['report-equipment-types'], 'equipment_types?select=id,name,icon&order=name.asc', 10 * 60000),
        staffActivity: detailQuery(['report-staff-activity', from, to], `staff_activity_log?select=id,staff_id,staff_role,action_type,target_type,target_id,created_at,details&${filter}&order=created_at.desc`),
        specialLoans: detailQuery(['report-special-loans', from, to], `special_loan_requests?select=id,borrower_id,borrower_name,external_borrower_org,equipment_type_name,quantity,equipment_numbers,loan_date,return_date,purpose,status,returned_at,created_at&${filter}&order=created_at.desc`)
    }
}

export function useReportData(dateRange: DateRange, activeTab: string = 'overview') {
    const queryClient = useQueryClient()
    const [reportSession, setReportSession] = useState<ReportSession | null>(null)
    useEffect(() => {
        const auth = supabase.auth
        const observer = observeReportSession(async () => {
            const { data, error } = await auth.getSession()
            return error ? null : data.session
        }, setReportSession, queryKey => queryClient.removeQueries({ queryKey }))
        const { data: { subscription } } = auth.onAuthStateChange(observer.update)
        return () => {
            subscription.unsubscribe()
            observer.dispose()
        }
    }, [queryClient])

    const session = reportSession?.signal.aborted ? null : reportSession
    const { from, to } = dateRange
    const fromDate = from.toISOString()
    const toDate = to.toISOString()
    const isOverview = activeTab === 'overview'
    const today = reportDateKey(new Date())

    const overview = useQuery({
        queryKey: [...(session?.queryKey ?? ['admin-report', 0]), 'overview', fromDate, toDate, today],
        queryFn: () => fetchOverview(session, fromDate, toDate),
        staleTime: 60000,
        enabled: isOverview && !!session
    })

    const queries = reportDetailQueries(session, fromDate, toDate)
    const readDetails = !isOverview && !!session
    const loans = useQuery({ ...queries.loans, enabled: readDetails })
    const reservations = useQuery({ ...queries.reservations, enabled: readDetails })
    const equipment = useQuery({ ...queries.equipment, enabled: readDetails })
    const overdue = useQuery({ ...queries.overdue, enabled: readDetails })
    const profiles = useQuery({ ...queries.profiles, enabled: readDetails })
    const equipmentTypes = useQuery({ ...queries.equipmentTypes, enabled: readDetails })
    const staffActivity = useQuery({ ...queries.staffActivity, enabled: !!session && activeTab === 'activity' })
    const specialLoans = useQuery({ ...queries.specialLoans, enabled: !!session && activeTab === 'loans' })

    const detailData = useMemo(() => {
        if (!readDetails || !loans.data || !reservations.data || !equipment.data ||
            !overdue.data || !profiles.data || !equipmentTypes.data) return undefined

        return buildReportData({
            loans: loans.data,
            reservations: reservations.data,
            equipment: equipment.data,
            rawOverdueLoans: overdue.data,
            profiles: profiles.data,
            equipmentTypes: equipmentTypes.data,
            staffActivityLog: staffActivity.data,
            specialLoansRaw: specialLoans.data
        }, from, to)
    }, [
        from, to, readDetails, loans.data, reservations.data, equipment.data, overdue.data,
        profiles.data, equipmentTypes.data, staffActivity.data, specialLoans.data
    ])

    const activeQueries = [loans, reservations, equipment, overdue, profiles, equipmentTypes]
    if (activeTab === 'activity') activeQueries.push(staffActivity)
    if (activeTab === 'loans') activeQueries.push(specialLoans)

    return {
        overviewData: session ? overview.data : undefined,
        data: detailData,
        isLoading: !session || (isOverview ? overview.isLoading : activeQueries.some(query => query.isLoading)),
        error: isOverview ? overview.error : activeQueries.find(query => query.error)?.error,
        printSignal: session?.signal,
        loadForPrint: session ? async () => {
            await session.readToken()
            const data = detailData ?? await loadPrintableReport(queryClient, dateRange, session)
            await session.readToken()
            return data
        } : undefined
    }
}

async function loadPrintableReport(queryClient: QueryClient, { from, to }: DateRange, session: ReportSession): Promise<ReportData> {
    const queries = reportDetailQueries(session, from.toISOString(), to.toISOString())
    const [loans, reservations, equipment, rawOverdueLoans, profiles, equipmentTypes] = await Promise.all([
        queryClient.fetchQuery(queries.loans), queryClient.fetchQuery(queries.reservations),
        queryClient.fetchQuery(queries.equipment), queryClient.fetchQuery(queries.overdue),
        queryClient.fetchQuery(queries.profiles), queryClient.fetchQuery(queries.equipmentTypes)
    ])
    return buildReportData({ loans, reservations, equipment, rawOverdueLoans, profiles, equipmentTypes }, from, to)
}

interface ReportDetails {
    loans: any[]
    reservations: any[]
    equipment: any[]
    rawOverdueLoans: any[]
    profiles: any[]
    equipmentTypes: any[]
    staffActivityLog?: any[]
    specialLoansRaw?: SpecialLoanItem[]
}

function buildReportData({
    loans, reservations, equipment, rawOverdueLoans, profiles, equipmentTypes,
    staffActivityLog = [], specialLoansRaw = []
}: ReportDetails, from: Date, to: Date): ReportData {
    const now = new Date()
    // Filter overdue loans accurately using return_time & date range constraints (due date or created_at within date range)
    const overdueLoans = Array.isArray(rawOverdueLoans)
        ? rawOverdueLoans.filter((loan: any) => {
            const dueDate = getDueDate(loan.end_date, loan.return_time)
            const loanCreatedAt = loan.created_at ? new Date(loan.created_at) : null
            const inDateRange = (dueDate >= from && dueDate <= to) ||
                (loanCreatedAt !== null && loanCreatedAt >= from && loanCreatedAt <= to)
            return now > dueDate && inDateRange
        })
        : []

    // Pre-build profile map for O(1) lookups
    const profileMap = new Map<string, any>()
    if (Array.isArray(profiles)) {
        profiles.forEach(p => profileMap.set(p.id, p))
    }

    // Process special loan stats
    let specialLoans: SpecialLoanItem[] = Array.isArray(specialLoansRaw) ? [...specialLoansRaw] : []
    if (specialLoans.length > 0 && profileMap.size > 0) {
        specialLoans = specialLoans.map(loan => {
            if (loan.borrower_id) {
                const profile = profileMap.get(loan.borrower_id)
                if (profile && profile.department) {
                    return {
                        ...loan,
                        borrower_department: typeof profile.department === 'string'
                            ? profile.department
                            : profile.department.name || ''
                    }
                }
            }
            return loan
        })
    }

    const specialLoanStats: SpecialLoanStats = {
        total: specialLoans.length,
        active: specialLoans.filter(l => l.status === 'active').length,
        returned: specialLoans.filter(l => l.status === 'returned').length,
        cancelled: specialLoans.filter(l => l.status === 'cancelled').length,
        totalEquipment: specialLoans.reduce((sum, l) => sum + (l.quantity || 0), 0),
        items: specialLoans
    }

    // Build borrowedEquipmentMap for immediate borrower lookup in EquipmentTab
    const borrowedEquipmentMap: Record<string, BorrowedEquipmentInfo> = {}
    if (Array.isArray(rawOverdueLoans)) {
        rawOverdueLoans.forEach((loan: any) => {
            if (loan.equipment_id && !borrowedEquipmentMap[loan.equipment_id]) {
                const profile = loan.profiles || profileMap.get(loan.user_id)
                const deptName = profile?.department
                    ? (typeof profile.department === 'string' ? profile.department : profile.department.name || '')
                    : ''
                borrowedEquipmentMap[loan.equipment_id] = {
                    loanId: loan.id,
                    borrowerId: loan.user_id,
                    borrowerName: profile ? `${profile.first_name || ''} ${profile.last_name || ''}`.trim() : 'ไม่ทราบชื่อ',
                    borrowerEmail: profile?.email,
                    borrowerDepartment: deptName,
                    borrowerAvatar: profile?.avatar_url,
                    startDate: loan.start_date,
                    endDate: loan.end_date,
                    returnTime: loan.return_time
                }
            }
        })
    }

    // Use processor functions (with optimized O(N) performance)
    const loanStats = calculateLoanStats(loans, overdueLoans)
    const reservationStats = calculateReservationStats(reservations)
    const equipmentStats = calculateEquipmentStats(equipment)
    const popularEquipment = calculatePopularEquipment(loans, reservations, equipment)
    const equipmentUsageMap = calculateEquipmentUsageMap(loans, equipment)
    const overdueItems = formatOverdueItems(overdueLoans)
    const { userStats, departments, departmentStats } = calculateUserStats(profiles, loans, reservations, overdueLoans)
    const staffActivity = processStaffActivityLog(staffActivityLog, profiles)
    const monthlyStats = calculateMonthlyStats(loans, reservations, equipment, profiles, equipmentTypes)

    // Count today's loans
    const todayStart = reportDateBoundary(reportDateKey(now)).getTime()
    const todayLoans = Array.isArray(loans)
        ? loans.filter((loan: any) => {
            const createdAt = Date.parse(loan.created_at)
            return createdAt >= todayStart && createdAt < todayStart + 86_400_000
        }).length
        : 0

    // Build a set of equipment IDs that are currently borrowed (loan status = approved)
    const borrowedEquipmentIds = new Set<string>(
        Array.isArray(rawOverdueLoans)
            ? rawOverdueLoans.filter((l: any) => l.equipment_id).map((l: any) => l.equipment_id)
            : []
    )

    return {
        loanStats,
        reservationStats,
        equipmentStats,
        popularEquipment,
        overdueItems,
        todayLoans,
        userStats,
        departments,
        departmentStats,
        staffActivity,
        monthlyStats,
        equipmentTypes: Array.isArray(equipmentTypes) ? equipmentTypes : [],
        allEquipment: Array.isArray(equipment) ? equipment : [],
        borrowedEquipmentIds,
        borrowedEquipmentMap,
        equipmentUsageMap,
        specialLoanStats
    }
}

import { getDashboardActivity, type DashboardActivity } from './dashboard-activity'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'

export interface AdminDashboardStats {
    equipment: number
    equipmentAvailable: number
    equipmentBorrowed: number
    equipmentMaintenance: number
    pendingUsers: number
    totalUsers: number
    pendingTypes: number
    pendingLoans: number
    activeLoans: number
    overdueLoans: number
    pendingReservations: number
}

export interface AdminPendingUser {
    id: string
    email: string
    first_name: string | null
    last_name: string | null
    title: string | null
    user_type: string | null
    pending_user_type: string | null
    user_type_request_id: string | null
    phone_number: string | null
    user_id: string | null
    avatar_url: string | null
    created_at: string
    departments: { name: string } | null
}

export type AdminEquipmentCategory = z.infer<typeof inventorySchema>['equipmentCategories'][number]

export interface AdminPendingLoan {
    id: string
    start_date: string
    end_date: string
    return_time?: string | null
    reason: string | null
    created_at: string
    profiles: {
        first_name: string | null
        last_name: string | null
        email: string | null
        phone_number: string | null
        user_id: string | null
    } | null
    equipment: {
        id: string
        name: string | null
        equipment_number: string | null
    } | null
}

export type AdminOverdueLoan = DashboardActivity['overdueLoans'][number]

export interface AdminDashboardData {
    stats: AdminDashboardStats
    pendingUsers: AdminPendingUser[]
    equipmentCategories: AdminEquipmentCategory[]
    pendingLoans: AdminPendingLoan[]
    overdueLoans: AdminOverdueLoan[]
}

const inventorySchema = z.object({
    equipment: z.number(), equipmentAvailable: z.number(), equipmentBorrowed: z.number(), equipmentMaintenance: z.number(),
    equipmentCategories: z.array(z.object({
        id: z.string(), name: z.string(), total: z.number(), available: z.number(),
        borrowed: z.number(), maintenance: z.number(),
    })),
})

export async function getAdminDashboardData(): Promise<AdminDashboardData> {
    const supabase = await createClient()
    const [inventory, activity, users, pending, types, requests] = await Promise.all([
        supabase.rpc('dashboard_inventory'),
        getDashboardActivity(),
        supabase.from('profiles').select('id', { count: 'exact', head: true }),
        supabase.from('profiles').select('id, email, first_name, last_name, title, user_type, pending_user_type, user_type_request_id, phone_number, user_id, avatar_url, created_at, departments(name)', { count: 'exact' })
            .eq('status', 'pending').order('created_at', { ascending: false }).limit(6),
        supabase.from('profiles').select('id', { count: 'exact', head: true })
            .not('pending_user_type', 'is', null).not('user_type_request_id', 'is', null),
        supabase.from('loanRequests').select('id, start_date, end_date, return_time, reason, created_at, profiles!fk_loanrequests_profiles(first_name, last_name, email, phone_number, user_id), equipment(id, name, equipment_number)')
            .eq('status', 'pending').order('created_at', { ascending: false }).limit(6),
    ])

    for (const query of [inventory, users, pending, types, requests]) {
        if (query.error) throw query.error
    }
    if (!inventory.data || users.count == null || pending.count == null || types.count == null) throw new Error('Dashboard data incomplete')
    const { equipmentCategories, ...equipment } = inventorySchema.parse(inventory.data)
    return {
        stats: {
            ...equipment, pendingTypes: types.count, pendingUsers: pending.count, totalUsers: users.count,
            pendingLoans: activity.pending, activeLoans: activity.approved,
            overdueLoans: activity.overdue, pendingReservations: activity.pendingReservations,
        },
        pendingUsers: pending.data as unknown as AdminPendingUser[],
        pendingLoans: requests.data as unknown as AdminPendingLoan[],
        overdueLoans: activity.overdueLoans,
        equipmentCategories,
    }
}

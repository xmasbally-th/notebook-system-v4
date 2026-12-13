import { createClient } from '@/lib/supabase/server'
import { z } from 'zod'

const text = z.string().nullable()
const activitySchema = z.object({
    pending: z.number(), approved: z.number(), overdue: z.number(), total: z.number(),
    pendingReservations: z.number(), todayBorrowed: z.number(), todayReturned: z.number(), todayDue: z.number(),
    overdueLoans: z.array(z.object({
        id: z.string(), start_date: z.string(), end_date: z.string(), return_time: text, days_overdue: z.number(),
        profiles: z.object({
            id: z.string(), first_name: text, last_name: text, phone_number: text, email: text, user_id: text,
        }).nullable(),
        equipment: z.object({ id: z.string(), name: text, equipment_number: text }).nullable(),
    })),
})
export type DashboardActivity = z.infer<typeof activitySchema>

// The count and the six oldest items come from one snapshot per server render.
export async function getDashboardActivity() {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('dashboard_activity', {})
    if (error) throw error
    return activitySchema.parse(data)
}

import { useQuery } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase/client'

type PublicBookingConfig = {
    loan_limits_by_type: Record<string, number | {
        max_days: number
        max_items: number
        type_limits?: Record<string, number>
    }> | null
    opening_time: string | null
    closing_time: string | null
    break_start_time: string | null
    break_end_time: string | null
    closed_days: number[] | null
    closed_dates: string[] | null
    max_advance_booking_days: number | null
    is_loan_system_active: boolean | null
    is_reservation_active: boolean | null
}

export function usePublicBookingConfig() {
    return useQuery({
        queryKey: ['public-booking-config'],
        staleTime: 30_000,
        retry: 1,
        queryFn: async (): Promise<PublicBookingConfig> => {
            const { data, error } = await supabase.rpc('get_public_system_config')
            if (error || !data) throw new Error('ไม่สามารถโหลดการตั้งค่าระบบได้')
            return data as PublicBookingConfig
        },
    })
}

export function getPublicBookingLimits(config: PublicBookingConfig, userType: string) {
    const limits = config.loan_limits_by_type?.[userType]
    return {
        maxDays: typeof limits === 'object' ? limits.max_days ?? 7 : 7,
        maxItems: typeof limits === 'number' ? limits : limits?.max_items ?? 1,
        typeLimits: typeof limits === 'object' ? limits.type_limits ?? {} : {},
    }
}

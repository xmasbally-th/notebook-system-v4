'use client'

import { useQuery } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase/client'
import type { Database } from '@/supabase/types'
import { useCurrentUserId } from './useCurrentUserId'

type Profile = Database['public']['Tables']['profiles']['Row']

export function useProfile(userId?: string) {
    const currentUserId = useCurrentUserId()
    const targetUserId = userId || currentUserId
    return useQuery({
        queryKey: ['profile', targetUserId ?? null],
        enabled: Boolean(targetUserId),
        staleTime: 30000, // 30 seconds
        retry: 1,
        queryFn: async ({ signal }): Promise<Profile | null> => {
            try {
                if (!targetUserId) return null

                const { data, error } = await supabase
                    .from('profiles')
                    .select('*')
                    .eq('id', targetUserId)
                    .abortSignal(signal)
                    .single()

                if (error) {
                    console.error('[useProfile] Supabase error:', error.message)
                    return null
                }

                return data as Profile
            } catch (err: any) {
                console.error('[useProfile] Exception:', err?.message || err)
                return null
            }
        },
    })
}

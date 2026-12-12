'use client'

import { useState, useCallback, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getSupabaseBrowserClient } from '@/lib/supabase-helpers'

type NewUser = {
    id: string
    email: string
    first_name: string | null
    last_name: string | null
    status: string
    created_at: string
}

const POLL_INTERVAL = 10000 // 10 seconds

export function useRealtimeUsers(isAdmin: boolean) {
    const [newUser, setNewUser] = useState<NewUser | null>(null)
    const previous = useRef({ count: 0, latest: '' })
    const { data, refetch } = useQuery({
        queryKey: ['admin', 'pending-user-count'],
        enabled: isAdmin,
        refetchInterval: POLL_INTERVAL,
        queryFn: async ({ signal }) => {
            const client = getSupabaseBrowserClient()
            if (!client) throw new Error('Supabase unavailable')
            const { data, count, error } = await client.from('profiles')
                .select('id,email,first_name,last_name,status,created_at', { count: 'exact' })
                .eq('status', 'pending').order('created_at', { ascending: false }).limit(1)
                .abortSignal(signal)
            if (error) throw error
            const latest = data?.[0] as NewUser | undefined
            const total = count ?? 0
            if (!signal.aborted) {
                if (latest && total > previous.current.count && latest.id !== previous.current.latest) {
                    setNewUser(latest)
                }
                previous.current = { count: total, latest: latest?.id ?? '' }
            }
            return total
        },
    })
    const pendingCount = isAdmin ? data ?? 0 : 0
    const clearNewUser = useCallback(() => setNewUser(null), [])

    return { pendingCount, newUser, clearNewUser, refetch }
}

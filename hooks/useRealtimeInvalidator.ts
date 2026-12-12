'use client'

import { useEffect, useEffectEvent, useId } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { getSupabaseBrowserClient } from '@/lib/supabase-helpers'

/**
 * Hook to invalidate query keys when Realtime events occur.
 * Uses singleton client and debounces invalidation to avoid rapid re-renders.
 */
export function useRealtimeInvalidator(
    tables: string[],
    queryKeys: string[][]
) {
    const queryClient = useQueryClient()
    const channelId = useId()
    const tableNames = tables.join(',')
    const invalidate = useEffectEvent(() => {
        queryKeys.forEach(queryKey => queryClient.invalidateQueries({ queryKey }))
    })

    useEffect(() => {
        const client = getSupabaseBrowserClient()
        if (!client || !tableNames) return

        const channel = client.channel(`invalidator-${channelId}`)
        let timer: ReturnType<typeof setTimeout> | undefined
        const schedule = () => {
            clearTimeout(timer)
            timer = setTimeout(() => invalidate(), 300)
        }
        for (const table of tableNames.split(',')) {
            channel.on('postgres_changes', { event: '*', schema: 'public', table }, schedule)
        }
        channel.subscribe()
        return () => {
            clearTimeout(timer)
            void client.removeChannel(channel)
        }
    }, [channelId, tableNames])
}

'use client'

import type { AuthChangeEvent, Session } from '@supabase/supabase-js'
import { useEffect, useState } from 'react'
import { getSupabaseBrowserClient, getSupabaseCredentials } from '@/lib/supabase-helpers'

export function useCurrentUserId() {
    // Undefined means the browser has not received its initial session yet.
    const [userId, setUserId] = useState<string | null | undefined>(() => {
        const { url, key } = getSupabaseCredentials()
        return url && key ? undefined : null
    })

    useEffect(() => {
        const client = getSupabaseBrowserClient()
        if (!client) return

        const { data: { subscription } } = client.auth.onAuthStateChange((_event: AuthChangeEvent, session: Session | null) => {
            setUserId(session?.user.id ?? null)
        })

        return () => subscription.unsubscribe()
    }, [])

    return userId
}

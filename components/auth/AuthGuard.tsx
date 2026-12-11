'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { useQueryClient } from '@tanstack/react-query'
import type { AuthChangeEvent, Session } from '@supabase/supabase-js'
import { getSupabaseBrowserClient, getSupabaseCredentials } from '@/lib/supabase-helpers'
import Loading from '@/components/ui/Loading'
import { getAuthReturnPath, withAuthReturn } from '@/lib/auth-return'

type Profile = {
    id: string
    status: 'pending' | 'approved' | 'rejected'
    role: 'user' | 'staff' | 'admin'
    first_name: string | null
    last_name: string | null
    phone_number: string | null
    title: string | null
    user_type: string | null
    department_id: string | null
    user_id: string | null
}

type AuthState = 'loading' | 'authenticated' | 'unauthenticated'

// Cache profile for 2 minutes — balance between freshness and performance.
// Pending-approval page handles the critical approval case via full page reload.
const CACHE_DURATION = 2 * 60 * 1000

// Routes that don't require profile check
const PUBLIC_PATHS = [
    '/',
    '/login',
    '/auth/callback',
    '/auth/auth-code-error'
]

const PENDING_PATHS = [
    '/pending-approval'
]

const SETUP_PATHS = [
    '/profile/setup',
    '/register/complete-profile'
]

// Use singleton client from supabase-helpers
function getSupabaseClient() {
    return getSupabaseBrowserClient()
}

export default function AuthGuard({ children }: { children: React.ReactNode }) {
    const router = useRouter()
    const pathname = usePathname()
    const queryClient = useQueryClient()

    const [authState, setAuthState] = useState<AuthState>('loading')
    const [profile, setProfile] = useState<Profile | null>(null)

    // Cache refs
    const profileCacheRef = useRef<{ data: Profile | null; timestamp: number } | null>(null)
    const lastRedirectRef = useRef<string | null>(null)

    // Check if current path matches any pattern
    const matchesPath = useCallback((patterns: string[]) => {
        return patterns.some(pattern => {
            // For root path, use exact match
            if (pattern === '/') {
                return pathname === '/'
            }
            // For other paths, use startsWith
            return pathname.startsWith(pattern)
        })
    }, [pathname])

    // Fetch profile with caching using direct fetch
    const fetchProfile = useCallback(async (uid: string, accessToken: string): Promise<Profile | null> => {
        // Reuse a recent profile for the same session user.
        const now = Date.now()
        if (profileCacheRef.current &&
            profileCacheRef.current.data?.id === uid &&
            (now - profileCacheRef.current.timestamp) < CACHE_DURATION) {
            return profileCacheRef.current.data
        }

        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), 10000)
        try {
            const { url, key } = getSupabaseCredentials()
            if (!url || !key) return null

            const response = await fetch(
                `${url}/rest/v1/profiles?id=eq.${uid}&select=id,status,role,first_name,last_name,phone_number,title,user_type,department_id,user_id`,
                {
                    headers: {
                        'apikey': key,
                        'Authorization': `Bearer ${accessToken}`
                    },
                    signal: controller.signal,
                    cache: 'no-store'
                }
            )

            if (!response.ok) {
                console.warn('AuthGuard: Failed to fetch profile, status:', response.status)
                return null
            }

            const data = await response.json()
            const profileData = data?.[0] as Profile | null

            // Update cache
            if (profileData) {
                profileCacheRef.current = {
                    data: profileData,
                    timestamp: now
                }
            }

            return profileData
        } catch (err: any) {
            // Handle abort error silently
            if (err?.name === 'AbortError') {
                console.warn('AuthGuard: Profile fetch timed out')
            } else {
                console.error('AuthGuard: Error fetching profile', err)
            }
            return null
        } finally {
            clearTimeout(timeoutId)
        }
    }, [])

    // Clear cache when needed
    const clearProfileCache = useCallback(() => {
        profileCacheRef.current = null
        queryClient.invalidateQueries({ queryKey: ['profile'] })
    }, [queryClient])

    // Handle redirects
    const handleRedirect = useCallback((targetPath: string) => {
        // Prevent redirect loops
        if (lastRedirectRef.current === targetPath || pathname === targetPath) {
            return
        }

        lastRedirectRef.current = targetPath
        router.push(targetPath)

        // Reset redirect ref after a short delay
        setTimeout(() => {
            lastRedirectRef.current = null
        }, 1000)
    }, [pathname, router])

    // Initial auth check
    useEffect(() => {
        let isMounted = true
        let profileLookup = 0
        const client = getSupabaseClient()

        // Listen for auth changes
        if (client) {
            const { data: { subscription } } = client.auth.onAuthStateChange(
                (event: AuthChangeEvent, session: Session | null) => {
                    if (!isMounted) return
                    const lookup = ++profileLookup

                    if (event === 'SIGNED_OUT') {
                        setProfile(null)
                        setAuthState('unauthenticated')
                        clearProfileCache()
                    } else if (session?.user) {
                        const id = session.user.id
                        setProfile(current => current?.id === id ? current : null)
                        setAuthState('authenticated')

                        // Clear cache on sign in to get fresh data
                        if (event === 'SIGNED_IN') {
                            clearProfileCache()
                        }

                        void fetchProfile(id, session.access_token).then(userProfile => {
                            if (isMounted && lookup === profileLookup) setProfile(userProfile)
                        })
                    } else if (event === 'INITIAL_SESSION' && !session) {
                        // If initial session check finishes and there's no session
                        setAuthState('unauthenticated')
                        setProfile(null)
                    }
                }
            )

            return () => {
                isMounted = false
                subscription.unsubscribe()
            }
        }

        return () => {
            isMounted = false
        }
    }, [fetchProfile, clearProfileCache])

    // Handle redirects based on auth and profile state
    useEffect(() => {
        // Skip during loading
        if (authState === 'loading') return

        const isPublicPath = matchesPath(PUBLIC_PATHS)
        const isPendingPath = matchesPath(PENDING_PATHS)
        const isSetupPath = matchesPath(SETUP_PATHS)
        const isEquipmentPath = pathname.startsWith('/equipment')

        // 1. Unauthenticated users handling
        if (authState === 'unauthenticated') {
            if (!isPublicPath && !isEquipmentPath) {
                // Protect private routes
                handleRedirect('/login')
            }
            return // Allow browsing public/equipment paths if not logged in
        }

        // 2. Authenticated users handling
        if (authState === 'authenticated' && profile) {
            const isProfileComplete = profile.first_name && profile.last_name && profile.phone_number && profile.title && profile.user_type && profile.department_id && profile.user_id
            const isPending = profile.status === 'pending'
            const isRejected = profile.status === 'rejected'
            const isApproved = profile.status === 'approved'
            const isAdmin = profile.role === 'admin'
            const isStaff = profile.role === 'staff'
            const isAdminPath = pathname.startsWith('/admin')
            const isStaffPath = pathname.startsWith('/staff')

            // 1. If pending or rejected, redirect to pending-approval
            if (isPending || isRejected) {
                if (!isPendingPath && !isSetupPath) {
                    const current = new URLSearchParams(window.location.search).get('redirect')
                    handleRedirect(withAuthReturn('/pending-approval', current))
                }
                return
            }

            // 2. If approved but profile incomplete, we don't redirect here anymore.
            // A global ProfileCompletionPopup will handle showing a popup instead.
            
            // 3. If approved and profile complete, but on pending/setup page, redirect to home
            if (isApproved && isProfileComplete && (isPendingPath || isSetupPath)) {
                const returnPath = getAuthReturnPath(new URLSearchParams(window.location.search).get('redirect'))
                handleRedirect(returnPath || '/')
                return
            }

            // Block admin routes for non-admins
            if (isAdminPath && !isAdmin) {
                handleRedirect(isStaff ? '/staff' : '/')
                return
            }

            // Block staff routes for regular users
            if (isStaffPath && !isStaff && !isAdmin) {
                handleRedirect('/')
                return
            }

            // Role-based home page auto-redirect (only when on exactly '/')
            if (isApproved && pathname === '/') {
                if (isAdmin) {
                    handleRedirect('/admin')
                    return
                } else if (isStaff) {
                    handleRedirect('/staff')
                    return
                }
            }
            
            // Allow them to stay on any other public/equipment paths (e.g. /equipment)
        }
    }, [authState, profile, pathname, matchesPath, handleRedirect])

    // Show loading spinner during initial load — but NOT for public/equipment pages
    if (authState === 'loading') {
        // P2: Let public/equipment pages render immediately without waiting for auth
        const isPublicPath = PUBLIC_PATHS.some(p =>
            p === '/' ? pathname === '/' : pathname.startsWith(p)
        )
        const isEquipmentPath = pathname.startsWith('/equipment')

        if (isPublicPath || isEquipmentPath) {
            return <>{children}</>
        }

        return (
            <div className="min-h-screen flex items-center justify-center bg-gray-50">
                <Loading text="กำลังตรวจสอบสิทธิ์…" />
            </div>
        )
    }

    return <>{children}</>
}

// Export a hook to invalidate profile cache externally
export function useInvalidateProfile() {
    const queryClient = useQueryClient()

    return useCallback(() => {
        queryClient.invalidateQueries({ queryKey: ['profile'] })
    }, [queryClient])
}

import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { getSessionReturnPath, isEquipmentLink, isOAuthVerifierCookie, withAuthReturn } from './lib/auth-return'

// Explicitly read env vars at module level for Node.js runtime
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

// Define route patterns
const PUBLIC_ROUTES = ['/', '/login', '/auth/callback', '/auth/auth-code-error']
const PENDING_ROUTES = ['/pending-approval']
const PROFILE_SETUP_ROUTES = ['/register/complete-profile', '/profile/setup']
const ADMIN_ROUTES = ['/admin']
const STAFF_ROUTES = ['/staff']

// Default export function - required by Next.js 16 proxy
export async function middleware(request: NextRequest) {
    const { pathname } = request.nextUrl
    // The callback exchanges PKCE itself, even if another tab had an expired session.
    if (pathname === '/auth/callback') return NextResponse.next()
    // These scheduler routes check their own bearer tokens and do not use browser sessions.
    if (['/api/internal/notification-outbox', '/api/cron/daily-tasks', '/api/cron/notification-outbox'].includes(pathname)) {
        return NextResponse.next()
    }
    let response = NextResponse.next({ request })
    const withAuthCookies = (result: NextResponse) => {
        response.cookies.getAll().forEach(cookie => result.cookies.set(cookie))
        return result
    }
    const redirect = (destination: string | URL) =>
        withAuthCookies(NextResponse.redirect(new URL(destination, request.nextUrl.origin), {
            headers: { 'Cache-Control': 'private, no-store' },
        }))

    // If env vars are not available, pass through without auth
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
        console.warn('Supabase env vars not configured, skipping auth')
        return response
    }

    const supabase = createServerClient(
        SUPABASE_URL,
        SUPABASE_ANON_KEY,
        {
            cookies: {
                getAll() {
                    // A rejected refresh must not delete a pending Google login in another tab.
                    return request.cookies.getAll().filter(cookie => !isOAuthVerifierCookie(cookie.name))
                },
                setAll(cookiesToSet) {
                    cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
                    response = NextResponse.next({ request })
                    cookiesToSet.forEach(({ name, value, options }) =>
                        response.cookies.set(name, value, options)
                    )
                },
            },
        }
    )

    const { data: { user }, error } = await supabase.auth.getUser()
    if (error && (error.name === 'AuthRetryableFetchError' || error.name === 'AuthUnknownError' ||
        error.status === 429 || (error.status ?? 0) >= 500)) {
        // The SDK may stage cookie deletions even for a rate limit. Keep the session for retry.
        const retry = new NextResponse('ตรวจสอบการเข้าสู่ระบบไม่ได้ชั่วคราว กรุณาลองโหลดหน้านี้อีกครั้ง', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
        })
        return response.cookies.getAll().some(cookie => cookie.value) ? withAuthCookies(retry) : retry
    }

    // Check route types
    const isPublicRoute = PUBLIC_ROUTES.some(route => {
        // For root path, use exact match
        if (route === '/') return pathname === '/'
        // For other paths, use startsWith
        return pathname.startsWith(route)
    })
    const isPendingRoute = PENDING_ROUTES.some(route => pathname.startsWith(route))
    const isProfileSetupRoute = PROFILE_SETUP_ROUTES.some(route => pathname.startsWith(route))
    const isAdminRoute = ADMIN_ROUTES.some(route => pathname.startsWith(route))
    const isStaffRoute = STAFF_ROUTES.some(route => pathname.startsWith(route))
    const equipmentLink = isEquipmentLink(pathname)
    const returnPath = getSessionReturnPath(request.nextUrl)

    // If no user and trying to access protected route, redirect to login
    if (!user && !isPublicRoute) {
        return redirect(withAuthReturn('/login', returnPath))
    }

    // If user exists, check profile and status
    if (user) {
        // Redirect logged-in users away from login page
        if (pathname === '/login') {
            return redirect(returnPath || '/')
        }

        // Get user profile for status/role checking (minimal select)
        const { data: profile, error: profileError } = await supabase
            .from('profiles')
            .select('status, role')
            .eq('id', user.id)
            .maybeSingle()

        if (equipmentLink && (profileError || !profile)) {
            return withAuthCookies(new NextResponse('ตรวจสอบบัญชีไม่ได้ กรุณาเปิดลิงก์ QR อีกครั้ง', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
            }))
        }

        if (profile) {
            const isPending = profile.status === 'pending'
            const isRejected = profile.status === 'rejected'
            const isApproved = profile.status === 'approved'
            const isAdminUser = profile.role === 'admin'
            const isStaffUser = profile.role === 'staff'

            if (equipmentLink && !isApproved) return redirect(withAuthReturn('/pending-approval', returnPath))

            // If pending/rejected, redirect to pending-approval
            if ((isPending || isRejected) && !isPendingRoute && !isProfileSetupRoute) {
                const url = request.nextUrl.clone()
                url.pathname = '/pending-approval'
                return redirect(url)
            }

            // If approved and trying to access pending-approval, redirect to home
            if (isApproved && isPendingRoute) {
                return redirect(returnPath || '/')
            }

            // Admin route access control
            if (isAdminRoute && !isAdminUser) {
                const url = request.nextUrl.clone()
                url.pathname = isStaffUser ? '/staff' : '/'
                return redirect(url)
            }

            // Staff route access control - staff and admin can access
            if (isStaffRoute && !isStaffUser && !isAdminUser) {
                const url = request.nextUrl.clone()
                url.pathname = '/'
                return redirect(url)
            }

            // Redirect based on role when accessing home page
            if (isApproved && pathname === '/') {
                if (isAdminUser) {
                    const url = request.nextUrl.clone()
                    url.pathname = '/admin'
                    return redirect(url)
                } else if (isStaffUser) {
                    const url = request.nextUrl.clone()
                    url.pathname = '/staff'
                    return redirect(url)
                }
            }
        }
    }

    return response
}

export const config = {
    matcher: [
        '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
    ],
}

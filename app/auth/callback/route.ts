
// Actually for Route Handlers in App Router with Cookie Auth, we need specific setup.
// But since we are using client-side auth mostly, let's see. 
// Standard Next.js + Supabase SSR pattern:

import { createServerClient, type CookieOptions } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'

function getReturnUrl(next: string | null, origin: string): URL {
    const home = new URL('/', origin)
    if (!next?.startsWith('/') || next.startsWith('//') || next.includes('\\')) return home

    try {
        const destination = new URL(next, home)
        return destination.origin === home.origin ? destination : home
    } catch {
        return home
    }
}

export async function GET(request: Request) {
    const { searchParams, origin } = new URL(request.url)
    const code = searchParams.get('code')

    if (code) {
        const cookieStore = await cookies()
        const supabase = createServerClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            {
                cookies: {
                    get(name: string) {
                        return cookieStore.get(name)?.value
                    },
                    set(name: string, value: string, options: CookieOptions) {
                        cookieStore.set({ name, value, ...options })
                    },
                    remove(name: string, options: CookieOptions) {
                        cookieStore.delete({ name, ...options })
                    },
                },
            }
        )
        const { error } = await supabase.auth.exchangeCodeForSession(code)
        if (!error) {
            return NextResponse.redirect(getReturnUrl(searchParams.get('next'), origin))
        }
    }

    // return the user to an error page with instructions
    return NextResponse.redirect(`${origin}/auth/auth-code-error`)
}

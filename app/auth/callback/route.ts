
// Actually for Route Handlers in App Router with Cookie Auth, we need specific setup.
// But since we are using client-side auth mostly, let's see. 
// Standard Next.js + Supabase SSR pattern:

import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { getAuthReturnPath, withAuthReturn } from '@/lib/auth-return'

function redirectWithinApp(path: string) {
    return new NextResponse(null, { status: 307, headers: { Location: path, 'Cache-Control': 'no-store' } })
}

export async function GET(request: Request) {
    const { searchParams } = new URL(request.url)
    const code = searchParams.get('code')
    const next = getAuthReturnPath(searchParams.get('next'))

    if (code) {
        const cookieStore = await cookies()
        const supabase = createServerClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            {
                cookies: {
                    getAll() {
                        return cookieStore.getAll()
                    },
                    setAll(values) {
                        values.forEach(({ name, value, options }) => cookieStore.set(name, value, options))
                    },
                },
            }
        )
        const { error } = await supabase.auth.exchangeCodeForSession(code)
        if (!error) {
            return redirectWithinApp(next || '/')
        }
    }

    // return the user to an error page with instructions
    return redirectWithinApp(withAuthReturn('/auth/auth-code-error', next))
}

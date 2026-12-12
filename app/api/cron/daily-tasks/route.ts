import { authorizeJob } from '@/lib/cron/authorize'
import { NextResponse } from 'next/server'
import { runDailyAutomation } from '@/lib/cron/dailyAutomation'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

async function handleCronRequest(request: Request) {
    const denied = authorizeJob(request, process.env.CRON_SECRET)
    if (denied) return denied

    try {
        const result = await runDailyAutomation()
        return NextResponse.json(result, { status: result.success ? 200 : 500 })
    } catch {
        console.error('[daily-automation] Unhandled job failure')
        return NextResponse.json({ error: 'Daily automation failed' }, { status: 500 })
    }
}

export async function GET(request: Request) {
    return handleCronRequest(request)
}

export async function POST(request: Request) {
    return handleCronRequest(request)
}

export function HEAD() {
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } })
}

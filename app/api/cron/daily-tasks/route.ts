import { createHash, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { runDailyAutomation } from '@/lib/cron/dailyAutomation'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

async function handleCronRequest(request: Request) {
    const cronSecret = process.env.CRON_SECRET
    if (!cronSecret?.trim()) {
        return NextResponse.json({ error: 'Daily automation unavailable' }, { status: 503 })
    }
    const actual = createHash('sha256').update(request.headers.get('authorization') || '').digest()
    const expected = createHash('sha256').update(`Bearer ${cronSecret}`).digest()
    if (!timingSafeEqual(actual, expected)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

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

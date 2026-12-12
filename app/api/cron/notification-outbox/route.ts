import { handleOutbox } from '@/lib/cron/outbox'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export function GET(request: Request) {
    return handleOutbox(request, process.env.CRON_SECRET)
}

// Next.js otherwise maps HEAD to GET, which would also claim deliveries.
export function HEAD() {
    return new Response(null, { status: 405, headers: { Allow: 'GET' } })
}

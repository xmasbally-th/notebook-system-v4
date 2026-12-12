import { handleOutbox } from '@/lib/cron/outbox'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export function POST(request: Request) {
    return handleOutbox(request, process.env.NOTIFICATION_OUTBOX_SECRET)
}

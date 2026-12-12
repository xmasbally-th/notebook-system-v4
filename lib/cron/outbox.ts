import { after } from 'next/server'
import { drainNotificationOutbox } from '@/lib/notificationOutbox'
import { authorizeJob } from '@/lib/cron/authorize'

export async function handleOutbox(request: Request, secret: string | undefined) {
    const denied = authorizeJob(request, secret)
    if (denied) return denied

    try {
        const result = await drainNotificationOutbox()
        return Response.json(result, { status: result.unsettled ? 503 : 200 })
    } catch {
        console.error('[notification-outbox] Unable to drain queue')
        return Response.json({ error: 'Notification delivery unavailable' }, { status: 503 })
    }
}

// Workers already has a minute timer. Vercel can deliver after the user receives the response.
export function scheduleOutboxDelivery() {
    if (process.env.VERCEL !== '1') return
    try {
        after(async () => {
            try {
                const result = await drainNotificationOutbox()
                if (result.unsettled) console.error('[notification-outbox] Unsettled deliveries', result.unsettled)
            } catch {
                console.error('[notification-outbox] Background delivery failed')
            }
        })
    } catch {
        // A committed handoff or return is still successful. Cron can reclaim the queued job.
        console.error('[notification-outbox] Could not schedule background delivery')
    }
}

import { after } from 'next/server'
import { DELIVERY_BATCH_SIZE, drainNotificationOutbox } from '@/lib/notificationOutbox'
import { authorizeJob } from '@/lib/cron/authorize'

export async function handleOutbox(request: Request, secret: string | undefined) {
    const denied = authorizeJob(request, secret)
    if (denied) return denied

    try {
        const result = { claimed: 0, completed: 0, retried: 0, unsettled: 0 }
        // Cap work per invocation. Do not start another batch near the route's 60 s limit.
        const until = Date.now() + 12_000
        for (let batch = 0; batch < 10; batch++) {
            const next = await drainNotificationOutbox()
            result.claimed += next.claimed
            result.completed += next.completed
            result.retried += next.retried
            result.unsettled += next.unsettled
            if (next.claimed !== DELIVERY_BATCH_SIZE || next.unsettled || next.retried || Date.now() >= until) break
        }
        return Response.json(result, { status: result.unsettled ? 503 : 200 })
    } catch {
        console.error('[notification-outbox] Unable to drain queue')
        return Response.json({ error: 'Notification delivery unavailable' }, { status: 503 })
    }
}

// Keep interactive requests to one batch. Cron can pick up any remaining work.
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

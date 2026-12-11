import { createHash, timingSafeEqual } from 'node:crypto'
import { drainNotificationOutbox } from '@/lib/notificationOutbox'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function digest(value: string) {
    return createHash('sha256').update(value).digest()
}

export async function POST(request: Request) {
    const secret = process.env.NOTIFICATION_OUTBOX_SECRET
    if (!secret?.trim()) return Response.json({ error: 'Notification delivery unavailable' }, { status: 503 })
    const authorization = request.headers.get('authorization') || ''
    if (!timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    try {
        return Response.json(await drainNotificationOutbox())
    } catch {
        console.error('[notification-outbox] Unable to drain queue')
        return Response.json({ error: 'Notification delivery unavailable' }, { status: 503 })
    }
}

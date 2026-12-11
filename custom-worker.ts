// @ts-ignore OpenNext generates this module before Wrangler bundles the Worker.
import nextWorker from './.open-next/worker.js'

type SchedulerEnv = { CRON_SECRET?: string; NOTIFICATION_OUTBOX_SECRET?: string }
const DAILY_CRON = '30 1 * * *'
const OUTBOX_CRON = '* * * * *'

export default {
    fetch: nextWorker.fetch,

    async scheduled(event: { cron: string }, env: SchedulerEnv, ctx: Parameters<typeof nextWorker.fetch>[2]) {
        const daily = event.cron === DAILY_CRON
        if (!daily && event.cron !== OUTBOX_CRON) {
            throw new Error('[scheduler] Unexpected cron schedule')
        }
        const label = daily ? 'daily-automation' : 'notification-outbox'
        const secret = daily ? env.CRON_SECRET : env.NOTIFICATION_OUTBOX_SECRET
        if (typeof secret !== 'string' || !secret.trim()) {
            if (daily) throw new Error('[daily-automation] Scheduled run unavailable: missing configuration')
            console.warn('[notification-outbox] Scheduled dispatch skipped: missing configuration')
            return
        }

        const path = daily ? '/api/cron/daily-tasks' : '/api/internal/notification-outbox'
        const request = new Request(`https://notebook-internal.invalid${path}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${secret}` },
        })
        const response = await nextWorker.fetch(request, env, ctx)
        if (!response.ok) {
            await response.body?.cancel().catch(() => {})
            throw new Error(`[${label}] Scheduled dispatch returned HTTP ${response.status}`)
        }

        const result: unknown = await response.json().catch(() => null)
        if (daily) {
            if ((result as { success?: unknown } | null)?.success !== true) {
                throw new Error('[daily-automation] Scheduled run did not complete successfully')
            }
            return
        }
        const unsettled = (result as { unsettled?: unknown } | null)?.unsettled
        if (typeof unsettled !== 'number' || !Number.isSafeInteger(unsettled) || unsettled < 0) {
            throw new Error('[notification-outbox] Scheduled dispatch returned an invalid result')
        }
        if (unsettled > 0) {
            throw new Error(`[notification-outbox] Scheduled dispatch left ${unsettled} unsettled deliveries`)
        }
    },
}

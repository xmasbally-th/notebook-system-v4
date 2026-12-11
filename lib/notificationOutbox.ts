import { createAdminClient } from './supabase/server'
import { formatThaiDate } from './formatThaiDate'
import { sendDiscordDelivery, sendWelpruDelivery, type NotificationType } from './notifications'
import { ADMIN_EVENT_DEFAULTS, USER_EVENT_DEFAULTS, applyTemplate, type EventConfig } from './serverNotify'

type Db = ReturnType<typeof createAdminClient>
type EventKey = 'reservation_converted' | 'loan_returned'
type Job = {
    id: string
    event_id: string
    channel: 'discord' | 'borrower_welpru' | 'admin_welpru'
    recipient: string
    lease_token: string
}
type Subject = {
    user_id: string
    equipment_id: string
    start_date?: string
    end_date?: string
    return_condition?: string | null
    return_notes?: string | null
}
type MessageContext = {
    eventKey: EventKey
    message: string
    discordType: NotificationType
    recipient: string | null
    vars: Record<string, string>
    userTitle?: string
    userBody?: string
}

function timeout() {
    return AbortSignal.timeout(8000)
}

async function getConfig(db: Db) {
    // Older installs may lack optional fields for channel-specific URLs and admin IDs.
    const { data, error } = await db.from('system_config').select('*').eq('id', 1).abortSignal(timeout()).single()
    if (error || !data) throw new Error('Notification settings unavailable')
    return data
}

async function loadMessage(db: Db, eventId: string, link: string): Promise<MessageContext> {
    const { data: event, error: eventError } = await db.from('notification_events')
        .select('event_key,target_id,actor_id,source').eq('id', eventId).abortSignal(timeout()).single()
    if (eventError || !event) throw new Error('Notification event unavailable')

    const eventKey = event.event_key as EventKey
    const converted = eventKey === 'reservation_converted'
    const staffReturn = eventKey === 'loan_returned' && event.source === 'staff'
    const subjectQuery = converted
        ? db.from('reservations').select('user_id,equipment_id,start_date,end_date')
        : db.from('loanRequests').select('user_id,equipment_id,return_condition,return_notes')
    const { data: subject, error: subjectError } = await subjectQuery.eq('id', event.target_id).abortSignal(timeout()).single().overrideTypes<Subject, { merge: false }>()
    if (subjectError || !subject) throw new Error('Notification subject unavailable')

    const [{ data: equipment, error: equipmentError }, { data: borrower, error: borrowerError }, { data: actor, error: actorError }] = await Promise.all([
        db.from('equipment').select('name,equipment_number').eq('id', subject.equipment_id).abortSignal(timeout()).maybeSingle(),
        db.from('profiles').select('first_name,last_name,user_id,department_id').eq('id', subject.user_id).abortSignal(timeout()).maybeSingle(),
        db.from('profiles').select('first_name,last_name,role').eq('id', event.actor_id).abortSignal(timeout()).maybeSingle(),
    ])
    if (equipmentError || borrowerError || actorError) throw new Error('Notification context unavailable')
    const equipmentName = equipment?.name || (converted ? 'ไม่ทราบ' : staffReturn ? 'Unknown Equipment' : '')
    const equipmentNumber = equipment?.equipment_number || (converted ? '-' : staffReturn ? 'No Number' : '')
    const borrowerName = `${borrower?.first_name || ''} ${borrower?.last_name || ''}`.trim() || (staffReturn ? 'Unknown User' : '')
    const actorName = `${actor?.first_name || ''} ${actor?.last_name || ''}`.trim() || (staffReturn ? 'Staff' : '')
    const recipient = borrower?.user_id?.trim() || null
    const vars = { equipment: equipmentName, borrower: borrowerName }

    if (converted) {
        let department = '-'
        if (borrower?.department_id) {
            const { data, error } = await db.from('departments').select('name').eq('id', borrower.department_id).abortSignal(timeout()).maybeSingle()
            if (error) throw new Error('Notification department unavailable')
            department = data?.name || '-'
        }
        return {
            eventKey, vars, recipient, discordType: 'loan',
            message: `🔄 **แปลงการจองเป็นการยืม**\n\n` +
                `👤 **ผู้ยืม:** ${borrowerName}\n🏢 **หน่วยงาน:** ${department}\n\n` +
                `📦 **อุปกรณ์:** ${equipmentName}\n🔖 **รหัส:** #${equipmentNumber}\n\n` +
                `📅 **วันที่รับ:** ${formatThaiDate(subject.start_date ?? '')}\n📅 **วันที่คืน:** ${formatThaiDate(subject.end_date ?? '')}\n\n` +
                `👨‍💼 **ดำเนินการโดย:** ${actorName}\n✅ **สถานะ:** อนุมัติอัตโนมัติ (จากการจอง)\n` +
                `🔗 [ดูรายการยืมของฉัน](${link})`,
        }
    }

    const condition = subject.return_condition
    const notes = subject.return_notes
    if (staffReturn) {
        const label = condition === 'good' ? '🟢 ดี' : condition === 'damaged' ? '🟡 ชำรุด' : condition === 'missing_parts' ? '🟠 ขาดชิ้นส่วน' : '🔴 สูญหาย'
        return {
            eventKey, recipient, discordType: 'loan',
            vars: { ...vars, condition: condition === 'good' ? 'ดี' : 'ชำรุด/ขาดชิ้นส่วน/สูญหาย' },
            userTitle: '🙏 ช่วยประเมินการใช้งานหน่อยนะ!',
            userBody: `คุณคืน ${equipmentName} เรียบร้อยแล้ว — กดประเมินผลการใช้งานได้เลยที่ระบบยืมคืน ใช้เวลาไม่ถึง 1 นาที`,
            message: `📥 **คืนอุปกรณ์แล้ว (Returned)**\n\n` +
                `📦 **อุปกรณ์:** ${equipmentName} (${equipmentNumber})\n👤 **ผู้ยืม:** ${borrowerName}\n` +
                `🔧 **สภาพส่งคืน:** ${label}\n💬 **หมายเหตุ:** ${notes || '-'}\n` +
                `👮 **ผู้รับคืน:** ${actorName} (${actor?.role || 'staff'})\n🔗 [ประเมินการใช้งานได้เลย](${link})`,
        }
    }

    const label = condition === 'good' ? 'ปกติ' : condition === 'damaged' ? 'ชำรุด' : 'อุปกรณ์ไม่ครบ'
    return {
        eventKey, vars, recipient, discordType: condition === 'good' ? 'loan' : 'maintenance',
        message: `${condition === 'good' ? '✅' : '⚠️'} **คืนอุปกรณ์ (Admin)**\n\n` +
            `📦 **อุปกรณ์:** ${equipmentName} (${equipmentNumber})\n👤 **ผู้ยืม:** ${borrowerName}\n` +
            `🛠 **สภาพ:** ${label}\n${notes ? `📝 **หมายเหตุ:** ${notes}\n` : ''}` +
            `👑 **บันทึกโดย:** Admin\n🔗 [ดูรายการยืมของฉัน](${link})`,
    }
}

async function deliver(job: Job, context: MessageContext, config: Awaited<ReturnType<typeof getConfig>>, appUrl: string) {
    const prefs = (config.notification_settings?.[context.eventKey] ?? {}) as EventConfig
    if (job.channel === 'discord') {
        if (config.discord_notifications_enabled === false || prefs.discord === false) return true
        const [heading, ...lines] = context.message.split('\n').filter(Boolean)
        const embed = {
            title: heading.replace(/^[*#\s]+|[*#\s]+$/g, ''),
            description: lines.join('\n'),
            color: 0x22C55E,
            timestamp: new Date().toISOString(),
            footer: { text: 'ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์' },
        }
        return sendDiscordDelivery({ embeds: [embed] }, context.discordType, config)
    }

    if (!config.welpru_notifications_enabled) return true
    const apiKey = config.welpru_api_key || process.env.WELPRU_API_KEY || null
    if (job.channel === 'borrower_welpru') {
        if (prefs.welpru === false || job.recipient !== context.recipient) return true
        const defaults = USER_EVENT_DEFAULTS[context.eventKey]
        const title = context.userTitle ?? applyTemplate(prefs.welpru_title || defaults?.title || '', context.vars)
        const body = context.userBody ?? applyTemplate(prefs.welpru_body || defaults?.body || '', context.vars)
        return title && body ? sendWelpruDelivery(job.recipient, { title, body, link: `${appUrl}/my-loans` }, apiKey) : true
    }

    const admins: unknown[] = Array.isArray(config.admin_welpru_ids) ? config.admin_welpru_ids : []
    if (prefs.admin_welpru !== true || !admins.some(id => typeof id === 'string' && id.trim() === job.recipient)) return true
    const defaults = ADMIN_EVENT_DEFAULTS[context.eventKey]
    const title = prefs.admin_welpru_title ?? applyTemplate(defaults?.title || '', context.vars)
    const body = prefs.admin_welpru_body ?? applyTemplate(defaults?.body || '', context.vars)
    const link = defaults?.link ? `${process.env.NEXT_PUBLIC_APP_URL || ''}${defaults.link}` : undefined
    return title && body ? sendWelpruDelivery(job.recipient, { title, body, link }, apiKey) : true
}

export async function drainNotificationOutbox() {
    const db = createAdminClient()
    // Five distinct events fit within the 50-subrequest limit on Workers Free.
    const { data, error } = await db.rpc('claim_notification_deliveries', { p_limit: 5 }).abortSignal(timeout())
    if (error || !data) throw new Error('Unable to claim notification deliveries')
    const jobs = data as Job[]
    const totals = { claimed: jobs.length, completed: 0, retried: 0, unsettled: 0 }
    if (jobs.length === 0) return totals

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')
    const config = getConfig(db)
    const contexts = new Map<string, Promise<MessageContext>>()
    await Promise.all(jobs.map(async job => {
        if (!contexts.has(job.event_id)) contexts.set(job.event_id, loadMessage(db, job.event_id, `${appUrl}/my-loans`))
        let success = false
        try {
            const [message, settings] = await Promise.all([contexts.get(job.event_id)!, config])
            success = await deliver(job, message, settings, appUrl)
        } catch {
            // A failed provider call or context lookup can be attempted again after backoff.
        }
        try {
            const { data: finished, error: finishError } = await db.rpc('finish_notification_delivery', {
                p_id: job.id, p_lease_token: job.lease_token, p_success: success,
            }).abortSignal(timeout())
            if (finishError || !finished) totals.unsettled++
            else if (success) totals.completed++
            else totals.retried++
        } catch {
            totals.unsettled++
        }
    }))
    return totals
}

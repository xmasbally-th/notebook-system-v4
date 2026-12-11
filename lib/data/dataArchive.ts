'use server'

import { requireAdmin } from '@/lib/auth-guard'
import { createAdminClient } from '@/lib/supabase/server'

export interface ArchiveResult {
    deleted_notifications: number
    archived_at: string
}

/** Run notification retention using the saved policy and a verified actor. */
export async function runAutoArchiveAction(): Promise<ArchiveResult> {
    const { user, error: accessError } = await requireAdmin()
    if (accessError || !user) throw new Error(accessError || 'ต้องเป็นผู้ดูแลระบบที่ได้รับอนุมัติ')

    const { data, error } = await createAdminClient().rpc('run_data_archive', { p_actor_id: user.id })
    if (error?.code === '42501') throw new Error('ต้องเป็นผู้ดูแลระบบที่ได้รับอนุมัติ')
    if (error?.code === '22023') throw new Error('ระยะเก็บรักษาการแจ้งเตือนต้องอยู่ระหว่าง 30 ถึง 3,650 วัน')
    if (error || !data) throw new Error('ไม่สามารถรัน Archive ได้ กรุณาตรวจสอบการตั้งค่าแล้วลองใหม่')

    return data as ArchiveResult
}

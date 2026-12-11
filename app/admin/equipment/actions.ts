'use server'

import { createClient, createAdminClient } from '@/lib/supabase/server'
import { requireAdmin, requireStaff } from '@/lib/auth-guard'
import { notifyAndLog } from '@/lib/serverNotify'
import { revalidatePath } from 'next/cache'

export interface EquipmentInput {
    name: string
    equipment_number: string
    brand?: string | null
    model?: string | null
    equipment_type_id?: string | null
    status: 'ready' | 'borrowed' | 'reserved' | 'maintenance' | 'retired'
    location?: Record<string, any> | null
    specifications?: Record<string, any> | null
    images?: string[]
    is_active?: boolean
}

/**
 * Fetch paginated, filtered equipment list along with aggregate counts
 */
export async function getPaginatedEquipment(params: {
    page: number
    pageSize: number
    search?: string
    status?: string
    type?: string
}) {
    const auth = await requireStaff()
    if (auth.error) return { error: auth.error }

    const supabase = await createClient()
    const { page, pageSize, search, status, type } = params

    // 1. Build main query
    let query = supabase
        .from('equipment')
        .select('*, equipment_types(name, icon)', { count: 'exact' })

    if (search) {
        query = query.or(`name.ilike.%${search}%,equipment_number.ilike.%${search}%,brand.ilike.%${search}%,model.ilike.%${search}%`)
    }
    if (status && status !== 'all') {
        query = query.eq('status', status)
    }
    if (type && type !== 'all') {
        query = query.eq('equipment_type_id', type)
    }

    const from = (page - 1) * pageSize
    const to = from + pageSize - 1
    query = query.range(from, to).order('created_at', { ascending: false })

    const { data: items, count, error } = await query
    if (error) return { error: error.message }

    // 2. Fetch all statuses for stats computation
    const { data: allStatuses, error: statsError } = await supabase
        .from('equipment')
        .select('status')

    const stats = {
        total: 0,
        ready: 0,
        borrowed: 0,
        reserved: 0,
        maintenance: 0,
        retired: 0,
    }

    if (!statsError && allStatuses) {
        stats.total = allStatuses.length
        allStatuses.forEach((item: any) => {
            const s = item.status
            if (s === 'ready' || s === 'active') stats.ready++
            else if (s === 'borrowed') stats.borrowed++
            else if (s === 'reserved') stats.reserved++
            else if (s === 'maintenance') stats.maintenance++
            else if (s === 'retired') stats.retired++
        })
    }

    return {
        items: items || [],
        count: count || 0,
        stats,
    }
}

/**
 * Admin Action: Create new equipment
 */
export async function createEquipmentAction(input: EquipmentInput) {
    const auth = await requireAdmin()
    if (auth.error || !auth.user) {
        return { error: auth.error || 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    if (!input.name || !input.equipment_number) {
        return { error: 'กรุณาระบุชื่อและหมายเลขครุภัณฑ์' }
    }

    const adminClient = createAdminClient()

    // Check duplicate equipment number
    const { data: existing } = await adminClient
        .from('equipment')
        .select('id')
        .eq('equipment_number', input.equipment_number)
        .maybeSingle()

    if (existing) {
        return { error: 'หมายเลขครุภัณฑ์นี้มีอยู่แล้วในระบบ' }
    }

    const { data: inserted, error } = await adminClient
        .from('equipment')
        .insert({
            name: input.name,
            equipment_number: input.equipment_number,
            brand: input.brand || null,
            model: input.model || null,
            equipment_type_id: input.equipment_type_id || null,
            status: input.status,
            location: input.location || null,
            specifications: input.specifications || null,
            images: input.images || [],
            is_active: input.is_active ?? true,
        })
        .select('id, name, equipment_number')
        .single()

    if (error || !inserted) {
        return { error: error?.message || 'ไม่สามารถเพิ่มอุปกรณ์ได้' }
    }

    // Log Activity & Notify Discord
    const statusLabels: Record<string, string> = {
        ready: 'พร้อมใช้งาน',
        borrowed: 'ยืม',
        reserved: 'จอง',
        maintenance: 'บำรุงรักษา',
        retired: 'เลิกใช้งาน',
    }

    await notifyAndLog({
        discordMessage:
            `➕ **เพิ่มอุปกรณ์ใหม่ (Admin)**\n\n` +
            `📦 **อุปกรณ์:** ${inserted.name}\n` +
            `🔖 **รหัสครุภัณฑ์:** #${inserted.equipment_number}\n` +
            `⚙️ **สถานะแรกเริ่ม:** ${statusLabels[input.status] || input.status}\n` +
            `👑 **ดำเนินการโดย:** Admin`,
        discordType: 'general',
        activity: {
            staffId: auth.user.id,
            staffRole: 'admin',
            actionType: 'create_equipment' as any,
            targetType: 'equipment' as any,
            targetId: inserted.id,
            details: { name: inserted.name, equipment_number: inserted.equipment_number },
        },
    })

    revalidatePath('/equipment')
    revalidatePath('/admin/equipment')

    return { success: true, id: inserted.id }
}

/**
 * Admin Action: Update equipment details
 */
export async function updateEquipmentAction(
    id: string,
    input: Omit<EquipmentInput, 'status' | 'is_active'>,
) {
    const auth = await requireAdmin()
    if (auth.error || !auth.user) {
        return { error: auth.error || 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    if (!input.name || !input.equipment_number) {
        return { error: 'กรุณาระบุชื่อและหมายเลขครุภัณฑ์' }
    }

    const adminClient = createAdminClient()

    // Check duplicate equipment number excluding current ID
    const { data: existing } = await adminClient
        .from('equipment')
        .select('id')
        .eq('equipment_number', input.equipment_number)
        .neq('id', id)
        .maybeSingle()

    if (existing) {
        return { error: 'หมายเลขครุภัณฑ์นี้มีอยู่แล้วในระบบ' }
    }

    const { data: updated, error } = await adminClient
        .from('equipment')
        .update({
            name: input.name,
            equipment_number: input.equipment_number,
            brand: input.brand || null,
            model: input.model || null,
            equipment_type_id: input.equipment_type_id || null,
            location: input.location || null,
            specifications: input.specifications || null,
            images: input.images || [],
            updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select('id, name, equipment_number')
        .single()

    if (error || !updated) {
        return { error: error?.message || 'ไม่สามารถแก้ไขข้อมูลอุปกรณ์ได้' }
    }

    await notifyAndLog({
        discordMessage:
            `✏️ **แก้ไขข้อมูลอุปกรณ์ (Admin)**\n\n` +
            `📦 **อุปกรณ์:** ${updated.name}\n` +
            `🔖 **รหัสครุภัณฑ์:** #${updated.equipment_number}`,
        discordType: 'general',
        activity: {
            staffId: auth.user.id,
            staffRole: 'admin',
            actionType: 'update_equipment',
            targetType: 'equipment',
            targetId: updated.id,
            details: { name: updated.name, equipment_number: updated.equipment_number },
        },
    })

    revalidatePath('/equipment')
    revalidatePath(`/equipment/${id}`)
    revalidatePath('/admin/equipment')

    return { success: true }
}

export async function updateEquipmentAvailabilityAction(
    id: string,
    expected: { status: string | null; isActive: boolean | null },
    next: { status: string; isActive: boolean },
) {
    const auth = await requireAdmin()
    if (auth.error || !auth.user) {
        return { error: auth.error || 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    const { error } = await createAdminClient().rpc('set_equipment_availability_atomic', {
        p_equipment_id: id,
        p_actor_id: auth.user.id,
        p_expected_status: expected.status,
        p_expected_is_active: expected.isActive,
        p_status: next.status,
        p_is_active: next.isActive,
    })

    if (error) return { error: error.message }

    revalidatePath('/equipment')
    revalidatePath(`/equipment/${id}`)
    revalidatePath('/admin/equipment')

    return { success: true }
}

/** Retire equipment and keep its lending history. */
export async function deleteEquipmentAction(id: string) {
    const auth = await requireAdmin()
    if (auth.error || !auth.user) {
        return { error: auth.error || 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    const { data: item, error } = await createAdminClient().rpc('retire_equipment_atomic', {
        p_equipment_id: id,
        p_actor_id: auth.user.id,
    }).single<{ applied: boolean; equipment_name: string; equipment_number: string }>()

    if (error || !item) return { error: error?.message || 'ปลดระวางอุปกรณ์ไม่สำเร็จ' }

    if (item.applied) {
        await notifyAndLog({
            discordMessage:
                `📦 **ปลดระวางอุปกรณ์ (Admin)**\n\n` +
                `📦 **อุปกรณ์:** ${item.equipment_name}\n` +
                `🔖 **รหัสครุภัณฑ์:** #${item.equipment_number}`,
            discordType: 'general',
        })
    }

    revalidatePath('/equipment')
    revalidatePath(`/equipment/${id}`)
    revalidatePath('/admin/equipment')

    return { success: true }
}

/**
 * Fetch all equipment for QR sticker generation and printing
 */
export async function getAllEquipmentForQrPrint(params?: { type?: string; status?: string }) {
    const auth = await requireStaff()
    if (auth.error) return { error: auth.error }

    const supabase = await createClient()
    let query = supabase
        .from('equipment')
        .select('id, name, equipment_number, status, equipment_types(name, icon)')
        .order('equipment_number', { ascending: true })

    if (params?.type && params.type !== 'all') {
        query = query.eq('equipment_type_id', params.type)
    }
    if (params?.status && params.status !== 'all') {
        query = query.eq('status', params.status)
    }

    const { data, error } = await query
    if (error) return { error: error.message }
    return { data }
}

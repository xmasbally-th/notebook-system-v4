'use server'

import { createAdminClient } from '@/lib/supabase/server'
import { requireAdmin, requireStaff } from '@/lib/auth-guard'
import { revalidatePath } from 'next/cache'
import {
    approveReservationSchema,
    rejectReservationSchema,
    markReadyReservationSchema,
    adminUpdateReservationSchema,
    adminForceCancelReservationSchema,
    adminDeleteReservationSchema,
    getReservationsQuerySchema,
    type AdminReservationEdit,
    type AdminReservationSnapshot
} from '@/lib/schemas/reservationSchema'
import { notifyAndLog } from '@/lib/serverNotify'
import { formatThaiDate, formatThaiTime } from '@/lib/formatThaiDate'
import { getBookingConflictDetails } from '@/lib/domain'
import { convertReservationToLoanAction } from '@/app/reservations/actions'

export { convertReservationToLoanAction }

export interface ReservationStats {
    total: number
    pending: number
    approved: number
    ready: number
    completed: number
    rejected: number
    cancelled: number
    expired: number
}

export interface ReservationItemData {
    id: string
    user_id: string
    equipment_id: string
    start_date: string
    end_date: string
    pickup_time: string | null
    return_time: string | null
    status: 'pending' | 'approved' | 'ready' | 'completed' | 'rejected' | 'cancelled' | 'expired'
    rejection_reason: string | null
    loan_id: string | null
    created_at: string
    updated_at: string | null
    approved_at: string | null
    approved_by: string | null
    ready_at: string | null
    ready_by: string | null
    completed_at: string | null
    completed_by: string | null
    profiles: {
        id: string
        first_name: string | null
        last_name: string | null
        email: string | null
        phone_number: string | null
        departments?: { name: string } | { name: string }[] | null
    } | null
    equipment: {
        id: string
        name: string
        equipment_number: string
        images: string[]
        equipment_types?: { name: string; icon: string } | null
    } | null
}

export interface GetReservationsResult {
    success: boolean
    items: ReservationItemData[]
    total: number
    totalPages: number
    page: number
    pageSize: number
    stats: ReservationStats
    error?: string
}

/**
 * ดึงรายการการจองแบบ Paginated พร้อมสถิติภาพรวม (Global Stats) ในรอบเดียว
 */
export async function getReservationsAction(params: {
    status?: string
    search?: string
    page?: number
    pageSize?: number
}): Promise<GetReservationsResult> {
    const parseResult = getReservationsQuerySchema.safeParse(params)
    const { error: authError } = await requireStaff()
    if (!parseResult.success || authError) {
        return {
            success: false,
            items: [],
            total: 0,
            totalPages: 1,
            page: 1,
            pageSize: 10,
            stats: { total: 0, pending: 0, approved: 0, ready: 0, completed: 0, rejected: 0, cancelled: 0, expired: 0 },
            error: authError || (parseResult.success ? 'ไม่มีสิทธิ์ดำเนินการ' : parseResult.error.issues[0]?.message || 'พารามิเตอร์ไม่ถูกต้อง')
        }
    }

    const { status, search, page, pageSize } = parseResult.data
    const adminClient = createAdminClient()

    try {
        // 1. ดึงสถิติภาพรวมทั้งหมด (Global Counts ไม่ผูกกับ Filter ตาราง)
        const statsPromise = adminClient
            .from('reservations')
            .select('status')

        // 2. ดึงข้อมูลการจองหลักพร้อม equipment
        let query = adminClient
            .from('reservations')
            .select('*, equipment(id, name, equipment_number, images, equipment_types(name, icon))', { count: 'exact' })
            .order('created_at', { ascending: false })

        if (status && status !== 'all') {
            query = query.eq('status', status)
        }

        // ค้นหาข้อความ
        if (search) {
            // ค้นหาทั้งอุปกรณ์และโปรไฟล์
            const [profilesMatch, equipMatch] = await Promise.all([
                adminClient
                    .from('profiles')
                    .select('id')
                    .or(`first_name.ilike.%${search}%,last_name.ilike.%${search}%,email.ilike.%${search}%`),
                adminClient
                    .from('equipment')
                    .select('id')
                    .or(`name.ilike.%${search}%,equipment_number.ilike.%${search}%`)
            ])

            const matchingUserIds = (profilesMatch.data || []).map(p => p.id)
            const matchingEquipIds = (equipMatch.data || []).map(e => e.id)

            if (matchingUserIds.length > 0 && matchingEquipIds.length > 0) {
                query = query.or(`user_id.in.(${matchingUserIds.join(',')}),equipment_id.in.(${matchingEquipIds.join(',')})`)
            } else if (matchingUserIds.length > 0) {
                query = query.in('user_id', matchingUserIds)
            } else if (matchingEquipIds.length > 0) {
                query = query.in('equipment_id', matchingEquipIds)
            } else {
                // ไม่มีผลลัพธ์ที่ตรงกับคำค้นหา
                return {
                    success: true,
                    items: [],
                    total: 0,
                    totalPages: 1,
                    page,
                    pageSize,
                    stats: { total: 0, pending: 0, approved: 0, ready: 0, completed: 0, rejected: 0, cancelled: 0, expired: 0 }
                }
            }
        }

        // กำหนด Pagination
        const from = (page - 1) * pageSize
        const to = from + pageSize - 1
        query = query.range(from, to)

        const [resList, statsList] = await Promise.all([query, statsPromise])

        if (resList.error) {
            console.error('[getReservationsAction] Query error:', resList.error)
            throw new Error('ไม่สามารถดึงข้อมูลการจองได้')
        }

        const rawItems = resList.data || []
        const totalCount = resList.count || 0

        // 3. Hydrate Profiles สำหรับรายการที่ดึงมา
        const userIds = Array.from(new Set(rawItems.map(r => r.user_id).filter(Boolean)))
        let profilesMap = new Map<string, any>()

        if (userIds.length > 0) {
            const { data: profiles } = await adminClient
                .from('profiles')
                .select('id, first_name, last_name, email, phone_number, departments(name)')
                .in('id', userIds)

            if (profiles) {
                profilesMap = new Map(profiles.map(p => [p.id, p]))
            }
        }

        const items: ReservationItemData[] = rawItems.map((r: any) => ({
            ...r,
            profiles: profilesMap.get(r.user_id) || null
        }))

        // 4. สรุปสถิติ Global Counts
        const allStatuses = statsList.data || []
        const stats: ReservationStats = {
            total: allStatuses.length,
            pending: allStatuses.filter((r: any) => r.status === 'pending').length,
            approved: allStatuses.filter((r: any) => r.status === 'approved').length,
            ready: allStatuses.filter((r: any) => r.status === 'ready').length,
            completed: allStatuses.filter((r: any) => r.status === 'completed').length,
            rejected: allStatuses.filter((r: any) => r.status === 'rejected').length,
            cancelled: allStatuses.filter((r: any) => r.status === 'cancelled').length,
            expired: allStatuses.filter((r: any) => r.status === 'expired').length,
        }

        return {
            success: true,
            items,
            total: totalCount,
            totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
            page,
            pageSize,
            stats
        }
    } catch (err: any) {
        console.error('[getReservationsAction] Error:', err)
        return {
            success: false,
            items: [],
            total: 0,
            totalPages: 1,
            page: 1,
            pageSize: 10,
            stats: { total: 0, pending: 0, approved: 0, ready: 0, completed: 0, rejected: 0, cancelled: 0, expired: 0 },
            error: err.message || 'เกิดข้อผิดพลาดในการโหลดข้อมูลการจอง'
        }
    }
}

/**
 * ดึงข้อมูลการจองพร้อมรายละเอียดอุปกรณ์และโปรไฟล์ผู้จอง (Hydration Pattern)
 * เนื่องจาก reservations.user_id ผูกกับ auth.users ไม่ใช่ public.profiles ทำให้ PostgREST ไม่สามารถ Join profiles อัตโนมัติได้
 */
async function getReservationWithBorrower(adminClient: any, reservationId: string) {
    const { data: reservation, error: fetchErr } = await adminClient
        .from('reservations')
        .select('*, equipment(id, name, equipment_number, status)')
        .eq('id', reservationId)
        .single()

    if (fetchErr || !reservation) {
        return { reservation: null, error: fetchErr }
    }

    let borrowerProfile: {
        id: string
        first_name: string | null
        last_name: string | null
        email: string | null
        user_id: string | null
        phone_number?: string | null
        departments?: { name: string } | null
    } | null = null

    if (reservation.user_id) {
        const { data: profile } = await adminClient
            .from('profiles')
            .select('id, first_name, last_name, email, user_id, phone_number, departments(name)')
            .eq('id', reservation.user_id)
            .single()

        if (profile) {
            borrowerProfile = profile
        }
    }

    return {
        reservation: {
            ...reservation,
            profiles: borrowerProfile
        },
        error: null
    }
}

/**
 * อนุมัติการจอง (Staff/Admin)
 */
export async function approveReservationAction(reservationId: string): Promise<{ success: boolean; error?: string; conflictInfo?: any }> {
    const parse = approveReservationSchema.safeParse({ reservationId })
    if (!parse.success) return { success: false, error: parse.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    const { user, profile, error: authError } = await requireStaff()
    if (authError || !user) return { success: false, error: authError || 'ไม่มีสิทธิ์ดำเนินการ' }

    const adminClient = createAdminClient()

    try {
        // 1. ดึงข้อมูลการจองเพื่อตรวจสอบ
        const { reservation, error: fetchErr } = await getReservationWithBorrower(adminClient, reservationId)

        if (fetchErr || !reservation) {
            return { success: false, error: 'ไม่พบข้อมูลการจอง' }
        }

        if (reservation.status !== 'pending') {
            return { success: false, error: `การจองนี้ไม่อยู่ในสถานะรออนุมัติ (สถานะปัจจุบัน: ${reservation.status})` }
        }

        const startDate = new Date(reservation.start_date)
        const endDate = new Date(reservation.end_date)
        if (endDate.getTime() < startDate.getTime()) {
            return { success: false, error: 'วันที่คืนต้องไม่ก่อนวันที่รับ' }
        }

        // 2. Conflict Guard: ตรวจสอบว่าระหว่างที่รออนุมัติ มีใครนำอุปกรณ์ไปยืม/จองซ้อนทับหรือไม่
        const currentRole = profile?.role || 'staff'
        const conflict = await getBookingConflictDetails({
            userId: reservation.user_id,
            equipmentId: reservation.equipment_id,
            startDate,
            endDate,
            bookingType: 'reservation',
            excludeReservationId: reservationId,
            userRole: currentRole
        })

        if (conflict.hasConflict) {
            return {
                success: false,
                error: conflict.formattedMessage || 'ไม่สามารถอนุมัติได้: อุปกรณ์นี้ติดคิวจองหรือยืมของผู้อื่นในช่วงเวลาดังกล่าว',
                conflictInfo: conflict
            }
        }

        // 3. อัปเดตสถานะเป็น approved
        const now = new Date().toISOString()
        const { data: changed, error: updateErr } = await adminClient
            .from('reservations')
            .update({
                status: 'approved',
                approved_at: now,
                approved_by: user.id,
                updated_at: now
            })
            .eq('id', reservationId)
            .eq('status', 'pending')
            .select('id')
            .maybeSingle()

        if (updateErr) {
            console.error('[approveReservationAction] Update error:', updateErr)
            return { success: false, error: updateErr.message }
        }
        if (!changed) return { success: false, error: 'การจองนี้ถูกดำเนินการแล้ว กรุณาโหลดข้อมูลใหม่' }

        // 4. ดึงข้อมูล Staff
        const { data: staffProfile } = await adminClient
            .from('profiles')
            .select('first_name, last_name, role')
            .eq('id', user.id)
            .single()

        const staffName = `${staffProfile?.first_name || ''} ${staffProfile?.last_name || ''}`.trim() || 'เจ้าหน้าที่'
        const staffRole = (staffProfile?.role as 'staff' | 'admin') || 'staff'
        const borrowerProfile = reservation.profiles as any
        const borrowerName = `${borrowerProfile?.first_name || ''} ${borrowerProfile?.last_name || ''}`.trim()
        const equipmentName = reservation.equipment?.name || 'อุปกรณ์'
        const equipmentNumber = reservation.equipment?.equipment_number || '-'
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

        // 5. ส่งการแจ้งเตือน Discord + WeLPRU + Activity Log
        await notifyAndLog({
            eventKey: 'reservation_approved',
            discordMessage:
                `✅ **อนุมัติการจองอุปกรณ์**\n\n` +
                `📦 **อุปกรณ์:** ${equipmentName} (#${equipmentNumber})\n` +
                `👤 **ผู้จอง:** ${borrowerName}\n` +
                `📅 **วันที่รับ:** ${formatThaiDate(reservation.start_date)}\n` +
                `📅 **วันที่คืน:** ${formatThaiDate(reservation.end_date)}\n` +
                `👨‍💼 **อนุมัติโดย:** ${staffName} (${staffRole})\n` +
                `🔗 [ดูรายการจอง](${appUrl}/admin/reservations)`,
            discordType: 'reservation',
            welpruUserIds: borrowerProfile?.user_id ? [borrowerProfile.user_id] : [],
            welpruVariables: {
                equipment: equipmentName,
                reserver: borrowerName
            },
            welpruLink: `${appUrl}/my-reservations`,
            activity: {
                staffId: user.id,
                staffRole,
                actionType: 'approve_reservation',
                targetType: 'reservation',
                targetId: reservationId,
                targetUserId: reservation.user_id,
                isSelfAction: reservation.user_id === user.id
            }
        })

        revalidatePath('/admin/reservations')
        revalidatePath('/staff/reservations')
        revalidatePath('/my-reservations')

        return { success: true }
    } catch (err: any) {
        console.error('[approveReservationAction] Error:', err)
        return { success: false, error: err.message || 'เกิดข้อผิดพลาดในการอนุมัติ' }
    }
}

/**
 * ปฏิเสธการจอง (Staff/Admin)
 */
export async function rejectReservationAction(reservationId: string, reason: string): Promise<{ success: boolean; error?: string }> {
    const parse = rejectReservationSchema.safeParse({ reservationId, reason })
    if (!parse.success) return { success: false, error: parse.error.issues[0]?.message || 'กรุณาระบุเหตุผลในการปฏิเสธ' }

    const { user, error: authError } = await requireStaff()
    if (authError || !user) return { success: false, error: authError || 'ไม่มีสิทธิ์ดำเนินการ' }

    const adminClient = createAdminClient()

    try {
        const { reservation, error: fetchErr } = await getReservationWithBorrower(adminClient, reservationId)

        if (fetchErr || !reservation) return { success: false, error: 'ไม่พบข้อมูลการจอง' }
        if (reservation.status !== 'pending') return { success: false, error: 'ปฏิเสธได้เฉพาะการจองที่รออนุมัติ' }

        const now = new Date().toISOString()
        const { data: changed, error: updateErr } = await adminClient
            .from('reservations')
            .update({
                status: 'rejected',
                rejection_reason: reason.trim(),
                updated_at: now
            })
            .eq('id', reservationId)
            .eq('status', 'pending')
            .select('id')
            .maybeSingle()

        if (updateErr) return { success: false, error: updateErr.message }
        if (!changed) return { success: false, error: 'การจองนี้ถูกดำเนินการแล้ว กรุณาโหลดข้อมูลใหม่' }

        const { data: staffProfile } = await adminClient
            .from('profiles')
            .select('first_name, last_name, role')
            .eq('id', user.id)
            .single()

        const staffName = `${staffProfile?.first_name || ''} ${staffProfile?.last_name || ''}`.trim() || 'เจ้าหน้าที่'
        const staffRole = (staffProfile?.role as 'staff' | 'admin') || 'staff'
        const borrowerProfile = reservation.profiles as any
        const borrowerName = `${borrowerProfile?.first_name || ''} ${borrowerProfile?.last_name || ''}`.trim()
        const equipmentName = reservation.equipment?.name || 'อุปกรณ์'
        const equipmentNumber = reservation.equipment?.equipment_number || '-'
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

        await notifyAndLog({
            eventKey: 'reservation_rejected',
            discordMessage:
                `❌ **ปฏิเสธการจองอุปกรณ์**\n\n` +
                `📦 **อุปกรณ์:** ${equipmentName} (#${equipmentNumber})\n` +
                `👤 **ผู้จอง:** ${borrowerName}\n` +
                `💬 **เหตุผล:** ${reason.trim()}\n` +
                `👨‍💼 **ดำเนินการโดย:** ${staffName} (${staffRole})\n` +
                `🔗 [ดูรายการจอง](${appUrl}/admin/reservations)`,
            discordType: 'reservation',
            welpruUserIds: borrowerProfile?.user_id ? [borrowerProfile.user_id] : [],
            welpruVariables: {
                equipment: equipmentName,
                reserver: borrowerName
            },
            welpruLink: `${appUrl}/my-reservations`,
            activity: {
                staffId: user.id,
                staffRole,
                actionType: 'reject_reservation',
                targetType: 'reservation',
                targetId: reservationId,
                targetUserId: reservation.user_id,
                details: { reason: reason.trim() }
            }
        })

        revalidatePath('/admin/reservations')
        revalidatePath('/staff/reservations')
        revalidatePath('/my-reservations')

        return { success: true }
    } catch (err: any) {
        console.error('[rejectReservationAction] Error:', err)
        return { success: false, error: err.message || 'เกิดข้อผิดพลาดในการปฏิเสธ' }
    }
}

/**
 * เปลี่ยนสถานะเป็นพร้อมรับ (Staff/Admin)
 */
export async function markReadyReservationAction(reservationId: string): Promise<{ success: boolean; error?: string }> {
    const parse = markReadyReservationSchema.safeParse({ reservationId })
    if (!parse.success) return { success: false, error: parse.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    const { user, error: authError } = await requireStaff()
    if (authError || !user) return { success: false, error: authError || 'ไม่มีสิทธิ์ดำเนินการ' }

    const adminClient = createAdminClient()

    try {
        const { reservation, error: fetchErr } = await getReservationWithBorrower(adminClient, reservationId)

        if (fetchErr || !reservation) return { success: false, error: 'ไม่พบข้อมูลการจอง' }
        if (reservation.status !== 'approved') return { success: false, error: 'แจ้งพร้อมรับได้เฉพาะการจองที่อนุมัติแล้ว' }

        const now = new Date().toISOString()
        const { data: changed, error: updateErr } = await adminClient
            .from('reservations')
            .update({
                status: 'ready',
                ready_at: now,
                ready_by: user.id,
                updated_at: now
            })
            .eq('id', reservationId)
            .eq('status', 'approved')
            .select('id')
            .maybeSingle()

        if (updateErr) return { success: false, error: updateErr.message }
        if (!changed) return { success: false, error: 'การจองนี้ถูกดำเนินการแล้ว กรุณาโหลดข้อมูลใหม่' }

        const { data: staffProfile } = await adminClient
            .from('profiles')
            .select('first_name, last_name, role')
            .eq('id', user.id)
            .single()

        const staffName = `${staffProfile?.first_name || ''} ${staffProfile?.last_name || ''}`.trim() || 'เจ้าหน้าที่'
        const staffRole = (staffProfile?.role as 'staff' | 'admin') || 'staff'
        const borrowerProfile = reservation.profiles as any
        const borrowerName = `${borrowerProfile?.first_name || ''} ${borrowerProfile?.last_name || ''}`.trim()
        const equipmentName = reservation.equipment?.name || 'อุปกรณ์'
        const equipmentNumber = reservation.equipment?.equipment_number || '-'
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

        await notifyAndLog({
            eventKey: 'reservation_ready',
            discordMessage:
                `🔔 **อุปกรณ์พร้อมให้รับแล้ว**\n\n` +
                `📦 **อุปกรณ์:** ${equipmentName} (#${equipmentNumber})\n` +
                `👤 **ผู้จอง:** ${borrowerName}\n` +
                `📅 **วันที่รับ:** ${formatThaiDate(reservation.start_date)}\n` +
                `👨‍💼 **แจ้งโดย:** ${staffName} (${staffRole})\n` +
                `🔗 [ดูรายการจอง](${appUrl}/admin/reservations)`,
            discordType: 'reservation',
            welpruUserIds: borrowerProfile?.user_id ? [borrowerProfile.user_id] : [],
            welpruVariables: {
                equipment: equipmentName,
                reserver: borrowerName
            },
            welpruLink: `${appUrl}/my-reservations`,
            activity: {
                staffId: user.id,
                staffRole,
                actionType: 'mark_ready',
                targetType: 'reservation',
                targetId: reservationId,
                targetUserId: reservation.user_id
            }
        })

        revalidatePath('/admin/reservations')
        revalidatePath('/staff/reservations')
        revalidatePath('/my-reservations')

        return { success: true }
    } catch (err: any) {
        console.error('[markReadyReservationAction] Error:', err)
        return { success: false, error: err.message || 'เกิดข้อผิดพลาด' }
    }
}

type AdminReservationResult =
    | { success: true }
    | { success: false; error: string; stale?: boolean }

async function changeReservation(
    snapshot: AdminReservationSnapshot,
    operation: 'edit' | 'cancel' | 'delete',
    changes: Record<string, string | null | undefined> = {}
): Promise<AdminReservationResult> {
    const { user, error: authError } = await requireAdmin()
    if (authError || !user) return { success: false, error: authError || 'เฉพาะผู้ดูแลระบบเท่านั้น' }

    const { error } = await createAdminClient().rpc('admin_change_reservation_atomic', {
        p_reservation_id: snapshot.reservationId,
        p_actor_id: user.id,
        p_expected_status: snapshot.expectedStatus,
        p_expected_updated_at: snapshot.expectedUpdatedAt,
        p_operation: operation,
        p_changes: changes,
    })

    if (error) {
        if (error.code === 'PT412') return { success: false, stale: true, error: error.message }
        if (error.message.startsWith('OVERLAP_RESERVATION:')) {
            return { success: false, error: 'ช่วงเวลาใหม่ที่เลือกทับซ้อนกับการจองหรือการยืมอื่น' }
        }
        return { success: false, error: error.message }
    }

    revalidatePath('/admin/reservations')
    revalidatePath('/staff/reservations')
    revalidatePath('/my-reservations')
    return { success: true }
}

/** ผู้ดูแลระบบแก้ไขข้อมูลการจอง */
export async function adminUpdateReservationAction(data: AdminReservationEdit): Promise<AdminReservationResult> {
    const parse = adminUpdateReservationSchema.safeParse(data)
    if (!parse.success) return { success: false, error: parse.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    const { reservationId, expectedStatus, expectedUpdatedAt, ...changes } = parse.data
    return changeReservation({ reservationId, expectedStatus, expectedUpdatedAt }, 'edit', changes)
}

/** ผู้ดูแลระบบบังคับยกเลิกการจอง */
export async function adminForceCancelReservationAction(
    data: AdminReservationSnapshot & { reason?: string }
): Promise<AdminReservationResult> {
    const parse = adminForceCancelReservationSchema.safeParse(data)
    if (!parse.success) return { success: false, error: parse.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    const { reason, ...snapshot } = parse.data
    return changeReservation(snapshot, 'cancel', reason ? { reason } : {})
}

/** ผู้ดูแลระบบลบข้อมูลการจองถาวร */
export async function adminDeleteReservationAction(data: AdminReservationSnapshot): Promise<AdminReservationResult> {
    const parse = adminDeleteReservationSchema.safeParse(data)
    if (!parse.success) return { success: false, error: parse.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    return changeReservation(parse.data, 'delete')
}

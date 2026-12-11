// Reservations API Library
import { getSupabaseCredentials } from './supabase-helpers'
import { logStaffActivity, ActionType } from './staffActivityLog'

export type ReservationStatus = 'pending' | 'approved' | 'ready' | 'completed' | 'rejected' | 'cancelled' | 'expired'

export interface Reservation {
    id: string
    user_id: string
    equipment_id: string
    start_date: string
    end_date: string
    status: ReservationStatus
    rejection_reason: string | null
    loan_id: string | null
    created_at: string
    ready_at: string | null
    // Joined data
    profiles?: {
        first_name: string | null
        last_name: string | null
        email: string | null
    }
    equipment?: {
        name: string
        equipment_number: string
        images: string[]
        equipment_type?: {
            name: string
            icon: string
        }
    }
}

// Get user's access token
async function getAccessToken(): Promise<string | null> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return null

    const { createBrowserClient } = await import('@supabase/ssr')
    const client = createBrowserClient(url, key)
    const { data: { session } } = await client.auth.getSession()
    return session?.access_token || null
}

// Get current user info
async function getCurrentUser(): Promise<{ id: string, role: 'admin' | 'staff' | 'user' } | null> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return null

    const { createBrowserClient } = await import('@supabase/ssr')
    const client = createBrowserClient(url, key)
    const { data: { session } } = await client.auth.getSession()

    if (!session?.user?.id) return null

    // Get user role from profiles
    const accessToken = session.access_token
    const response = await fetch(
        `${url}/rest/v1/profiles?id=eq.${session.user.id}&select=role`,
        {
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`
            }
        }
    )

    if (!response.ok) return null
    const profiles = await response.json()
    if (!profiles[0]) return null

    return { id: session.user.id, role: profiles[0].role }
}

/**
 * Check if user has type conflict (already has reservation/loan of same equipment type)
 * Note: This function requires the check_user_type_conflict RPC to be deployed in Supabase.
 * If the RPC is not available, it will gracefully skip the check.
 */
export async function checkTypeConflict(
    userId: string,
    equipmentId: string
): Promise<{ hasConflict: boolean; typeName?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { hasConflict: false }

    const accessToken = await getAccessToken()
    if (!accessToken) return { hasConflict: false }

    try {
        const response = await fetch(`${url}/rest/v1/rpc/check_user_type_conflict`, {
            method: 'POST',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                check_user_id: userId,
                check_equipment_id: equipmentId
            })
        })

        if (!response.ok) {
            // 400/404 means function doesn't exist - gracefully skip this check
            if (response.status === 400 || response.status === 404) {
                console.warn('[checkTypeConflict] RPC not available, skipping type conflict check')
                return { hasConflict: false }
            }
            console.error('[checkTypeConflict] HTTP Error:', response.status)
            return { hasConflict: false }
        }

        const hasConflict = await response.json()
        return { hasConflict }
    } catch (error) {
        console.error('[checkTypeConflict] Error:', error)
        return { hasConflict: false }
    }
}

/**
 * Check if time slot conflicts with existing reservations/loans
 * Note: This function requires the check_combined_reservation_conflict RPC.
 * If the RPC is not available, it falls back to direct queries.
 */
export async function checkTimeConflict(
    equipmentId: string,
    startDate: Date,
    endDate: Date,
    excludeReservationId?: string,
    excludeLoanId?: string
): Promise<boolean> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return false // Allow if can't check

    const accessToken = await getAccessToken()

    try {
        const response = await fetch(`${url}/rest/v1/rpc/check_combined_reservation_conflict`, {
            method: 'POST',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken || key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                target_equipment_id: equipmentId,
                new_start_date: startDate.toISOString(),
                new_end_date: endDate.toISOString(),
                exclude_reservation_id: excludeReservationId || null,
                exclude_loan_id: excludeLoanId || null
            })
        })

        // RPC not available - fallback to direct query
        if (response.status === 400 || response.status === 404) {
            console.warn('[checkTimeConflict] RPC not available, using fallback query')
            return await checkTimeConflictFallback(url, key, accessToken, equipmentId, startDate, endDate, excludeReservationId, excludeLoanId)
        }

        if (!response.ok) {
            console.warn('[checkTimeConflict] RPC error, allowing reservation')
            return false
        }
        return await response.json()
    } catch (error) {
        console.error('[checkTimeConflict] Error:', error)
        return false
    }
}

/**
 * Fallback: Direct query for time conflict check
 */
async function checkTimeConflictFallback(
    url: string,
    key: string,
    accessToken: string | null,
    equipmentId: string,
    startDate: Date,
    endDate: Date,
    excludeReservationId?: string,
    excludeLoanId?: string
): Promise<boolean> {
    try {
        const authHeader = accessToken ? `Bearer ${accessToken}` : `Bearer ${key}`

        // Check reservations
        let reservationQuery = `${url}/rest/v1/reservations?equipment_id=eq.${equipmentId}&status=in.(pending,approved,ready)&select=id,start_date,end_date,pickup_time,return_time`
        if (excludeReservationId) {
            reservationQuery += `&id=neq.${excludeReservationId}`
        }

        const reservationRes = await fetch(reservationQuery, {
            headers: { 'apikey': key, 'Authorization': authHeader }
        })

        if (reservationRes.ok) {
            const reservations = await reservationRes.json()
            for (const r of reservations) {
                const rStartDay = r.start_date.split('T')[0]
                const rEndDay = r.end_date.split('T')[0]
                const rPickup = r.pickup_time ? r.pickup_time.slice(0, 5) : '08:00'
                const rReturn = r.return_time ? r.return_time.slice(0, 5) : '17:00'
                const rStart = new Date(`${rStartDay}T${rPickup}:00+07:00`).getTime()
                const rEnd = new Date(`${rEndDay}T${rReturn}:00+07:00`).getTime()

                // Overlap check: start < rEnd && end > rStart
                if (startDate.getTime() < rEnd && endDate.getTime() > rStart) {
                    return true
                }
            }
        }

        // Check loans
        let loanQuery = `${url}/rest/v1/loanRequests?equipment_id=eq.${equipmentId}&status=in.(pending,approved)&select=id,start_date,end_date,return_time`
        if (excludeLoanId) {
            loanQuery += `&id=neq.${excludeLoanId}`
        }

        const loanRes = await fetch(loanQuery, {
            headers: { 'apikey': key, 'Authorization': authHeader }
        })

        if (loanRes.ok) {
            const loans = await loanRes.json()
            for (const l of loans) {
                const lStart = new Date(l.start_date).getTime()
                const lEndDay = l.end_date.split('T')[0]
                const lReturn = l.return_time ? l.return_time.slice(0, 5) : '17:00'
                const lEnd = new Date(`${lEndDay}T${lReturn}:00+07:00`).getTime()

                // Overlap check: start < lEnd && end > lStart
                if (startDate.getTime() < lEnd && endDate.getTime() > lStart) {
                    return true
                }
            }
        }

        // Check special loan requests
        const startDateStr = startDate.toISOString().split('T')[0]
        const endDateStr = endDate.toISOString().split('T')[0]
        const specialLoanQuery = `${url}/rest/v1/special_loan_requests?status=eq.active&loan_date=lte.${endDateStr}&return_date=gte.${startDateStr}&select=equipment_ids`

        const specialLoanRes = await fetch(specialLoanQuery, {
            headers: { 'apikey': key, 'Authorization': authHeader }
        })

        if (specialLoanRes.ok) {
            const specialLoans = await specialLoanRes.json()
            for (const sl of specialLoans) {
                if (sl.equipment_ids?.includes(equipmentId)) {
                    return true // Equipment is blocked by special loan
                }
            }
        }

        return false
    } catch (error) {
        console.error('[checkTimeConflictFallback] Error:', error)
        return false // Allow reservation if fallback fails
    }
}

/**
 * Create a new reservation
 */
export async function createReservation(
    equipmentId: string,
    startDate: string,
    endDate: string,
    pickupTime?: string,
    returnTime?: string
): Promise<{ success: boolean; error?: string; reservationId?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { success: false, error: 'Missing credentials' }

    // Start both fetch operations immediately (parallel)
    const userPromise = getCurrentUser()
    const accessTokenPromise = getAccessToken()

    const user = await userPromise
    if (!user) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    const accessToken = await accessTokenPromise
    if (!accessToken) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    // Validate dates and times
    const cleanPickupTime = pickupTime ? (pickupTime.length === 5 ? `${pickupTime}:00` : pickupTime) : '08:00:00'
    const cleanReturnTime = returnTime ? (returnTime.length === 5 ? `${returnTime}:00` : returnTime) : '17:00:00'
    const startDateTime = new Date(`${startDate.split('T')[0]}T${cleanPickupTime}+07:00`)
    const endDateTime = new Date(`${endDate.split('T')[0]}T${cleanReturnTime}+07:00`)

    // Get today at midnight for comparison
    const today = new Date()
    today.setHours(0, 0, 0, 0)

    // Check if start date is in the past
    const startDateOnly = new Date(`${startDate.split('T')[0]}T00:00:00+07:00`)
    if (startDateOnly < today) {
        return { success: false, error: 'วันที่รับต้องไม่เป็นวันที่ผ่านมาแล้ว' }
    }

    // Check if end date is before start date or end time before start time
    if (endDateTime.getTime() <= startDateTime.getTime()) {
        return { success: false, error: 'วันและเวลาที่คืนต้องอยู่หลังวันและเวลาที่รับอุปกรณ์' }
    }

    // Check type conflict (optional - skip if RPC not available)
    try {
        const typeConflict = await checkTypeConflict(user.id, equipmentId)
        if (typeConflict.hasConflict) {
            return { success: false, error: 'คุณมีการจองหรือยืมอุปกรณ์ประเภทนี้อยู่แล้ว' }
        }
    } catch (e) {
        console.warn('[createReservation] Type conflict check skipped (RPC may not be deployed)')
    }

    // Check time conflict with precise timestamps
    const timeConflict = await checkTimeConflict(equipmentId, startDateTime, endDateTime)
    if (timeConflict) {
        return { success: false, error: 'ช่วงเวลาที่เลือกมีการจองหรือยืมอยู่แล้ว' }
    }

    // Determine if self-approve (Staff/Admin)
    const isSelfAction = user.role === 'staff' || user.role === 'admin'
    const status = isSelfAction ? 'approved' : 'pending'

    try {
        const response = await fetch(`${url}/rest/v1/reservations`, {
            method: 'POST',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'Prefer': 'return=representation'
            },
            body: JSON.stringify({
                user_id: user.id,
                equipment_id: equipmentId,
                start_date: startDateTime.toISOString(),
                end_date: endDateTime.toISOString(),
                status,
                pickup_time: cleanPickupTime,
                return_time: cleanReturnTime,
                approved_at: isSelfAction ? new Date().toISOString() : null,
                approved_by: isSelfAction ? user.id : null
            })
        })

        if (!response.ok) {
            const errorText = await response.text()
            console.error('[createReservation] Error:', errorText)

            // Parse database trigger errors for overlapping reservations/loans
            if (errorText.includes('OVERLAP_RESERVATION')) {
                return { success: false, error: 'ช่วงเวลาที่เลือกมีการจองอุปกรณ์นี้อยู่แล้ว' }
            }
            if (errorText.includes('OVERLAP_LOAN')) {
                return { success: false, error: 'อุปกรณ์นี้อยู่ระหว่างการยืมในช่วงเวลาที่เลือก' }
            }

            return { success: false, error: 'ไม่สามารถสร้างการจองได้' }
        }

        const data = await response.json()
        const reservationId = data[0]?.id

        // Log activity if self-action
        if (isSelfAction && reservationId) {
            await logStaffActivity({
                staffId: user.id,
                staffRole: user.role as 'staff' | 'admin',
                actionType: 'self_reserve',
                targetType: 'reservation',
                targetId: reservationId,
                targetUserId: user.id,
                isSelfAction: true,
                details: { note: 'จองด้วยตัวเอง (auto-approved)' }
            })
        }

        return { success: true, reservationId }
    } catch (error) {
        console.error('[createReservation] Error:', error)
        return { success: false, error: 'เกิดข้อผิดพลาด' }
    }
}

/**
 * Cancel a reservation (user action)
 */
export async function cancelReservation(
    reservationId: string
): Promise<{ success: boolean; error?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { success: false, error: 'Missing credentials' }

    const accessToken = await getAccessToken()
    if (!accessToken) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    try {
        const filters = new URLSearchParams({ id: `eq.${reservationId}`, status: 'in.(pending,approved)', select: 'id' })
        const response = await fetch(`${url}/rest/v1/reservations?${filters}`, {
            method: 'PATCH',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'Prefer': 'return=representation'
            },
            body: JSON.stringify({
                status: 'cancelled',
                updated_at: new Date().toISOString()
            })
        })

        if (!response.ok) {
            return { success: false, error: 'ไม่สามารถยกเลิกการจองได้' }
        }
        const changed = await response.json()
        if (!Array.isArray(changed) || changed.length !== 1) {
            return { success: false, error: 'การจองนี้เปลี่ยนสถานะแล้ว กรุณาโหลดข้อมูลใหม่' }
        }

        return { success: true }
    } catch (error) {
        console.error('[cancelReservation] Error:', error)
        return { success: false, error: 'เกิดข้อผิดพลาด' }
    }
}

/**
 * Staff: Approve a reservation
 */
export async function approveReservation(
    reservationId: string,
    targetUserId?: string
): Promise<{ success: boolean; error?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { success: false, error: 'Missing credentials' }

    // Start both fetch operations immediately (parallel)
    const userPromise = getCurrentUser()
    const accessTokenPromise = getAccessToken()

    const user = await userPromise
    if (!user || (user.role !== 'staff' && user.role !== 'admin')) {
        return { success: false, error: 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    const accessToken = await accessTokenPromise
    if (!accessToken) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    try {
        // First, fetch the reservation to validate dates
        const fetchResponse = await fetch(
            `${url}/rest/v1/reservations?id=eq.${reservationId}&select=start_date,end_date,status`,
            {
                headers: {
                    'apikey': key,
                    'Authorization': `Bearer ${accessToken}`
                }
            }
        )

        if (!fetchResponse.ok) {
            return { success: false, error: 'ไม่พบข้อมูลการจอง' }
        }

        const reservations = await fetchResponse.json()
        if (!reservations || reservations.length === 0) {
            return { success: false, error: 'ไม่พบการจองนี้' }
        }

        const reservation = reservations[0]

        // Check if already processed
        if (reservation.status !== 'pending') {
            return { success: false, error: `การจองนี้ไม่อยู่ในสถานะรออนุมัติ (สถานะ: ${reservation.status})` }
        }

        // Validate date range: end_date must be >= start_date
        const startDate = new Date(reservation.start_date)
        const endDate = new Date(reservation.end_date)

        const startDateOnly = new Date(startDate)
        startDateOnly.setHours(0, 0, 0, 0)
        const endDateOnly = new Date(endDate)
        endDateOnly.setHours(0, 0, 0, 0)

        if (endDateOnly < startDateOnly) {
            return {
                success: false,
                error: `ไม่สามารถอนุมัติได้: วันที่คืน (${endDate.toLocaleDateString('th-TH')}) ก่อนวันที่รับ (${startDate.toLocaleDateString('th-TH')})`
            }
        }

        // Update status
        const response = await fetch(`${url}/rest/v1/reservations?id=eq.${reservationId}`, {
            method: 'PATCH',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                status: 'approved',
                approved_at: new Date().toISOString(),
                approved_by: user.id,
                updated_at: new Date().toISOString()
            })
        })

        if (!response.ok) {
            return { success: false, error: 'ไม่สามารถอนุมัติได้' }
        }

        // Log activity
        await logStaffActivity({
            staffId: user.id,
            staffRole: user.role as 'staff' | 'admin',
            actionType: 'approve_reservation',
            targetType: 'reservation',
            targetId: reservationId,
            targetUserId,
            isSelfAction: targetUserId === user.id
        })

        return { success: true }
    } catch (error) {
        console.error('[approveReservation] Error:', error)
        return { success: false, error: 'เกิดข้อผิดพลาด' }
    }
}

/**
 * Staff: Reject a reservation
 */
export async function rejectReservation(
    reservationId: string,
    reason: string,
    targetUserId?: string
): Promise<{ success: boolean; error?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { success: false, error: 'Missing credentials' }

    // Start both fetch operations immediately (parallel)
    const userPromise = getCurrentUser()
    const accessTokenPromise = getAccessToken()

    const user = await userPromise
    if (!user || (user.role !== 'staff' && user.role !== 'admin')) {
        return { success: false, error: 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    const accessToken = await accessTokenPromise
    if (!accessToken) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    try {
        const response = await fetch(`${url}/rest/v1/reservations?id=eq.${reservationId}`, {
            method: 'PATCH',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                status: 'rejected',
                rejection_reason: reason,
                updated_at: new Date().toISOString()
            })
        })

        if (!response.ok) {
            return { success: false, error: 'ไม่สามารถปฏิเสธได้' }
        }

        // Log activity
        await logStaffActivity({
            staffId: user.id,
            staffRole: user.role as 'staff' | 'admin',
            actionType: 'reject_reservation',
            targetType: 'reservation',
            targetId: reservationId,
            targetUserId,
            details: { reason }
        })

        return { success: true }
    } catch (error) {
        console.error('[rejectReservation] Error:', error)
        return { success: false, error: 'เกิดข้อผิดพลาด' }
    }
}

/**
 * Staff: Mark reservation as ready (starts 5-min countdown)
 */
export async function markReservationReady(
    reservationId: string,
    targetUserId?: string
): Promise<{ success: boolean; error?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { success: false, error: 'Missing credentials' }

    // Start both fetch operations immediately (parallel)
    const userPromise = getCurrentUser()
    const accessTokenPromise = getAccessToken()

    const user = await userPromise
    if (!user || (user.role !== 'staff' && user.role !== 'admin')) {
        return { success: false, error: 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    const accessToken = await accessTokenPromise
    if (!accessToken) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    try {
        const response = await fetch(`${url}/rest/v1/reservations?id=eq.${reservationId}`, {
            method: 'PATCH',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                status: 'ready',
                ready_at: new Date().toISOString(),
                ready_by: user.id,
                updated_at: new Date().toISOString()
            })
        })

        if (!response.ok) {
            return { success: false, error: 'ไม่สามารถเปลี่ยนสถานะได้' }
        }

        // Log activity
        await logStaffActivity({
            staffId: user.id,
            staffRole: user.role as 'staff' | 'admin',
            actionType: 'mark_ready',
            targetType: 'reservation',
            targetId: reservationId,
            targetUserId
        })

        return { success: true }
    } catch (error) {
        console.error('[markReservationReady] Error:', error)
        return { success: false, error: 'เกิดข้อผิดพลาด' }
    }
}

/**
 * Staff: Convert reservation to loan (complete the reservation)
 */
export async function convertReservationToLoan(
    reservationId: string,
    reservation: Reservation
): Promise<{ success: boolean; error?: string; loanId?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { success: false, error: 'Missing credentials' }

    // Start both fetch operations immediately (parallel)
    const userPromise = getCurrentUser()
    const accessTokenPromise = getAccessToken()

    const user = await userPromise
    if (!user || (user.role !== 'staff' && user.role !== 'admin')) {
        return { success: false, error: 'ไม่มีสิทธิ์ดำเนินการ' }
    }

    const accessToken = await accessTokenPromise
    if (!accessToken) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    try {
        // 1. Create loan request (auto-approved)
        const loanResponse = await fetch(`${url}/rest/v1/loanRequests`, {
            method: 'POST',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'Prefer': 'return=representation'
            },
            body: JSON.stringify({
                user_id: reservation.user_id,
                equipment_id: reservation.equipment_id,
                start_date: reservation.start_date,
                end_date: reservation.end_date,
                status: 'approved'
            })
        })

        if (!loanResponse.ok) {
            return { success: false, error: 'ไม่สามารถสร้างคำขอยืมได้' }
        }

        const loanData = await loanResponse.json()
        const loanId = loanData[0]?.id

        // 2. Update reservation status to completed
        await fetch(`${url}/rest/v1/reservations?id=eq.${reservationId}`, {
            method: 'PATCH',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                status: 'completed',
                loan_id: loanId,
                completed_at: new Date().toISOString(),
                completed_by: user.id,
                updated_at: new Date().toISOString()
            })
        })

        // 3. Update equipment status to borrowed
        await fetch(`${url}/rest/v1/equipment?id=eq.${reservation.equipment_id}`, {
            method: 'PATCH',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                status: 'borrowed'
            })
        })

        // Log activity
        await logStaffActivity({
            staffId: user.id,
            staffRole: user.role as 'staff' | 'admin',
            actionType: 'convert_to_loan',
            targetType: 'reservation',
            targetId: reservationId,
            targetUserId: reservation.user_id,
            isSelfAction: reservation.user_id === user.id,
            details: { loan_id: loanId }
        })

        return { success: true, loanId }
    } catch (error) {
        console.error('[convertReservationToLoan] Error:', error)
        return { success: false, error: 'เกิดข้อผิดพลาด' }
    }
}

/**
 * Admin: Update editable fields on any reservation
 */
export async function adminUpdateReservation(
    reservationId: string,
    updates: {
        start_date?: string
        end_date?: string
        pickup_time?: string | null
        return_time?: string | null
        status?: ReservationStatus
        rejection_reason?: string | null
    }
): Promise<{ success: boolean; error?: string }> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return { success: false, error: 'Missing credentials' }

    const userPromise = getCurrentUser()
    const accessTokenPromise = getAccessToken()

    const user = await userPromise
    if (!user || user.role !== 'admin') {
        return { success: false, error: 'เฉพาะ Admin เท่านั้นที่สามารถแก้ไขการจองได้' }
    }

    const accessToken = await accessTokenPromise
    if (!accessToken) return { success: false, error: 'กรุณาเข้าสู่ระบบ' }

    // Validate dates if both provided
    if (updates.start_date && updates.end_date) {
        const start = new Date(updates.start_date)
        const end = new Date(updates.end_date)
        start.setHours(0, 0, 0, 0)
        end.setHours(0, 0, 0, 0)
        if (end < start) {
            return { success: false, error: 'วันที่คืนต้องไม่ก่อนวันที่รับ' }
        }
    }

    try {
        const body: Record<string, any> = {
            updated_at: new Date().toISOString(),
        }
        if (updates.start_date !== undefined) body.start_date = updates.start_date
        if (updates.end_date !== undefined) body.end_date = updates.end_date
        if (updates.pickup_time !== undefined) body.pickup_time = updates.pickup_time || null
        if (updates.return_time !== undefined) body.return_time = updates.return_time || null
        if (updates.status !== undefined) body.status = updates.status
        if (updates.rejection_reason !== undefined) body.rejection_reason = updates.rejection_reason || null

        const response = await fetch(`${url}/rest/v1/reservations?id=eq.${reservationId}`, {
            method: 'PATCH',
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        })

        if (!response.ok) {
            return { success: false, error: 'ไม่สามารถแก้ไขการจองได้' }
        }

        await logStaffActivity({
            staffId: user.id,
            staffRole: 'admin',
            actionType: 'edit_reservation',
            targetType: 'reservation',
            targetId: reservationId,
            isSelfAction: false,
            details: { updated_fields: Object.keys(updates) }
        })

        return { success: true }
    } catch (error) {
        console.error('[adminUpdateReservation] Error:', error)
        return { success: false, error: 'เกิดข้อผิดพลาด' }
    }
}

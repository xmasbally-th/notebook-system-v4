import { equipmentIdPattern, equipmentNumberPattern } from '@/lib/qr-scan-resolver'
import { NextResponse } from 'next/server'
import { generateCounterToken } from '@/lib/counter-session'
import { createAdminClient } from '@/lib/supabase/server'

/**
 * Short URL redirect route handler: /eq/[id]
 * When scanned from mobile device sticker (or in-app scanner), generates a verified on-site token
 * and redirects directly to the counter borrowing flow with that equipment preselected.
 * Supports both equipment UUID and equipment_number.
 */
export async function GET(
    _request: Request,
    context: { params: Promise<{ id: string }> }
) {
    const { id: rawId } = await context.params
    let targetId = rawId.toLowerCase()
    if (!equipmentIdPattern.test(rawId)) {
        const code = rawId.trim()
        if (!code || code.length > 128) return new NextResponse('หมายเลขอุปกรณ์ไม่ถูกต้อง', { status: 404 })
        const adminClient = createAdminClient()
        const { data, error } = await adminClient
            .from('equipment')
            .select('id')
            .filter('equipment_number', 'imatch', equipmentNumberPattern(code, true))
            .limit(2)
        if (error) return new NextResponse('ค้นหาอุปกรณ์ไม่สำเร็จ กรุณาลองใหม่', { status: 503 })
        if (data.length === 0) return new NextResponse('ไม่พบอุปกรณ์ตามหมายเลขนี้', { status: 404 })
        if (data.length > 1) return new NextResponse('หมายเลขตรงกับอุปกรณ์หลายรายการ กรุณาตรวจสอบรหัสเต็ม', { status: 409 })
        targetId = data[0].id
    }

    const token = generateCounterToken(targetId)
    if (!token) return new NextResponse('ไม่สามารถยืนยันการสแกนได้ กรุณาติดต่อเจ้าหน้าที่', { status: 503 })
    const destination = `/equipment/${encodeURIComponent(targetId)}?${new URLSearchParams({ mode: 'counter', token })}`

    // Keep the browser's host and the Auth cookies attached to that host.
    return new NextResponse(null, {
        status: 307,
        headers: { Location: destination, 'Cache-Control': 'private, no-store' },
    })
}

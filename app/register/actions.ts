'use server'

import { notifyAndLog } from '@/lib/serverNotify'
import { createClient } from '@/lib/supabase/server'
import { headers } from 'next/headers'
import { parseRegistrationFormData } from '@/lib/schemas'
import { BORROWER_TYPE_LABELS, isBorrowerType, type BorrowerType } from '@/lib/borrower-type'

// Verify Cloudflare Turnstile Token
async function verifyTurnstileToken(token: string) {
    const secretKey = process.env.TURNSTILE_SECRET_KEY
    if (!secretKey) {
        console.warn('TURNSTILE_SECRET_KEY is not set, skipping verification.')
        return true // Fail open if key is missing (dev mode safety)
    }

    const ip = (await headers()).get('x-forwarded-for') || '127.0.0.1'
    const formData = new FormData()
    formData.append('secret', secretKey)
    formData.append('response', token)
    formData.append('remoteip', ip)

    try {
        const result = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            body: formData,
        })

        const outcome = await result.json()
        return outcome.success
    } catch (e) {
        console.error('Turnstile verification failed:', e)
        return false
    }
}

export type RegistrationState = {
    success?: boolean
    error?: string
    next?: 'pending-approval' | 'profile' | 'return'
}

type RegistrationClient = Awaited<ReturnType<typeof createClient>>

async function submitTypeRequest(supabase: RegistrationClient, userType: BorrowerType) {
    return supabase.rpc('submit_borrower_type_request', { p_user_type: userType }).single()
}

export async function requestBorrowerTypeAction(userType: unknown) {
    if (!isBorrowerType(userType)) return { error: 'กรุณาเลือกประเภทผู้ยืม' }

    const { data, error } = await submitTypeRequest(await createClient(), userType)
    if (error || !data) return { error: 'ส่งคำขอประเภทผู้ยืมไม่สำเร็จ กรุณาลองใหม่' }
    return { success: true }
}

export async function completeRegistrationAction(
    prevState: RegistrationState,
    formData: FormData
): Promise<RegistrationState> {
    const turnstileToken = formData.get('cf-turnstile-response') as string

    // 1. Verify Turnstile
    const isHuman = await verifyTurnstileToken(turnstileToken)
    if (!isHuman) {
        return { error: 'กรุณายืนยันตัวตนผ่านระบบความปลอดภัย (Security Check Failed)' }
    }

    const supabase = await createClient()

    // 2. Get Current User
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
        return { error: 'ไม่พบข้อมูลผู้ใช้งาน กรุณาเข้าสู่ระบบใหม่' }
    }

    // 3. Parse & Validate Data with Zod
    const parsed = parseRegistrationFormData(formData)
    if (!parsed.success) {
        const firstError = parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง'
        return { error: firstError }
    }

    const { title, firstName, lastName, phone, userType, departmentId, userId: profileUserId } = parsed.data

    const { data: currentProfile, error: profileError } = await supabase
        .from('profiles')
        .select('status, user_type, pending_user_type')
        .eq('id', user.id)
        .single()

    if (profileError || !currentProfile) return { error: 'โหลดข้อมูลผู้ใช้งานไม่สำเร็จ กรุณาลองใหม่' }

    const { error: updateError } = await supabase
        .from('profiles')
        .update({
            title,
            first_name: firstName,
            last_name: lastName,
            phone_number: phone,
            department_id: departmentId,
            user_id: profileUserId,
            updated_at: new Date().toISOString(),
        })
        .eq('id', user.id)

    if (updateError) {
        return { error: 'บันทึกข้อมูลส่วนตัวไม่สำเร็จ กรุณาลองใหม่' }
    }

    if (currentProfile.status === 'rejected' ||
        (!currentProfile.user_type && currentProfile.pending_user_type !== userType)) {
        const { data: request, error } = await submitTypeRequest(supabase, userType)
        if (error || !request) {
            return { error: 'บันทึกข้อมูลส่วนตัวแล้ว แต่ส่งคำขอประเภทผู้ยืมไม่สำเร็จ กรุณาลองส่งอีกครั้ง' }
        }
    }

    if (currentProfile.status !== 'approved') {
        try {
            await notifyNewRegistration(supabase, user.id, userType)
        } catch {
            console.error('[completeRegistration] Registration notification failed')
        }
        return { success: true, next: 'pending-approval' }
    }

    return { success: true, next: currentProfile.user_type ? 'return' : 'profile' }
}

async function notifyNewRegistration(supabase: RegistrationClient, userId: string, requestedType: BorrowerType) {
    const { data: profile } = await supabase
        .from('profiles')
        .select('first_name, last_name, email, user_id, phone_number, departments(name)')
        .eq('id', userId)
        .single()

    if (profile) {
        const fullName = `${profile.first_name || ''} ${profile.last_name || ''}`.trim()
        const department = profile.departments as { name: string } | { name: string }[] | null
        const dept = (Array.isArray(department) ? department[0] : department)?.name || 'ไม่ระบุ'
        const userIdCode = profile.user_id || 'ไม่ระบุ'

        const userTypeLabel = BORROWER_TYPE_LABELS[requestedType]
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')

        const discordEmbed = {
            title: '🔔 มีผู้ลงทะเบียนสมาชิกใหม่ (New Registration)',
            description: `มีผู้ใช้ใหม่ลงทะเบียนและรอการอนุมัติสิทธิ์เข้าใช้งานระบบ`,
            color: 0xEAB308, // Yellow/Amber
            fields: [
                { name: '👤 ชื่อ-นามสกุล', value: fullName || '-', inline: true },
                { name: '🎓 ประเภท / รหัส', value: `${userTypeLabel} (${userIdCode})`, inline: true },
                { name: '🏢 สังกัด / สาขาวิชา', value: dept, inline: false },
                { name: '📞 เบอร์โทรศัพท์', value: profile.phone_number || '-', inline: true },
                { name: '📧 อีเมล', value: profile.email || '-', inline: true },
                { name: '🔗 จัดการผู้ใช้งาน', value: `[คลิกเพื่อตรวจสอบและอนุมัติ](${appUrl}/admin/users)`, inline: false }
            ],
            timestamp: new Date().toISOString(),
            footer: { text: 'ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์' }
        }

        const fallbackMessage = `
**🔔 มีผู้ลงทะเบียนสมาชิกใหม่ (New Registration)**
👤 **ชื่อ-นามสกุล:** ${fullName}
🎓 **ประเภท:** ${userTypeLabel} (#${userIdCode})
🏢 **สังกัด:** ${dept}
📞 **เบอร์โทร:** ${profile.phone_number || '-'}
📧 **อีเมล:** ${profile.email}
🔗 [ตรวจสอบและอนุมัติ](${appUrl}/admin/users)
        `.trim()

        await notifyAndLog({
            eventKey: 'new_registration',
            discordMessage: fallbackMessage,
            discordEmbed,
            discordType: 'auth',
            welpruVariables: {
                name: fullName,
                user_id: userIdCode,
                department: dept,
            },
        })
    }
}

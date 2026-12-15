'use server'

import { createAdminClient } from '@/lib/supabase/server'
import { requireAdmin, requireStaff } from '@/lib/auth-guard'
import { sendApprovalEmail } from '@/lib/email'
import { sendDiscordNotification, sendWeLPRUNotification } from '@/lib/notifications'
import { revalidatePath } from 'next/cache'
import {
    updateUserStatusSchema,
    updateUserRoleSchema,
    bulkUpdateUserStatusSchema,
    updateUserProfileSchema,
    reviewBorrowerTypeSchema,
    uuidSchema
} from '@/lib/schemas'
import type { AccountStatus, AccountStatusSnapshot } from '@/lib/schemas/profileSchema'
import { reviewPageSize } from './review'

type NotificationProfile = {
    email: string
    title: string | null
    first_name: string | null
    last_name: string | null
    user_id: string | null
}

const staleAccount = 'ข้อมูลผู้ใช้เปลี่ยนแล้ว กรุณาโหลดข้อมูลใหม่'
type AdminClient = ReturnType<typeof createAdminClient>

async function applyAccountStatus(
    client: AdminClient,
    account: AccountStatusSnapshot,
    newStatus: AccountStatus,
    actor: { id: string; role: string },
    reason?: string | null,
) {
    if (account.expectedStatus === newStatus) return { error: staleAccount }
    if (newStatus === 'approved' && !account.isTypeApproved) {
        if (actor.role !== 'admin') return { error: 'ต้องให้ผู้ดูแลระบบอนุมัติประเภทผู้ยืมก่อน' }
        if (!account.requestId) return { error: 'ผู้ใช้ยังไม่ได้ส่งประเภทผู้ยืมเพื่อขออนุมัติ' }
        const { data, error } = await client.rpc('review_borrower_type_request', {
            p_profile_id: account.userId,
            p_request_id: account.requestId,
            p_actor_id: actor.id,
            p_approve: true,
            p_approve_account: true,
            p_expected_status: account.expectedStatus,
        }).single<NotificationProfile>()
        if (error || !data) return { error: error?.message ?? staleAccount }
        return { user: data }
    }

    const query = client.from('profiles')
        .update({ status: newStatus, reject_reason: newStatus === 'rejected' ? reason || null : null })
        .eq('id', account.userId)
        .eq('status', account.expectedStatus)
    if (actor.role === 'staff') query.eq('role', 'user')
    if (newStatus === 'approved') query.not('user_type', 'is', null)

    const { data, error } = await query.select('email, first_name, last_name, title, user_id')
        .maybeSingle<NotificationProfile>()
    if (error || !data) return { error: error?.message ?? staleAccount }
    return { user: data }
}

async function notifyAccountStatus(
    profiles: NotificationProfile[],
    status: AccountStatus,
    actorEmail?: string,
    bulk = false,
) {
    if (status === 'pending' || profiles.length === 0) return
    const approved = status === 'approved'
    const names = profiles.map(p => [p.title, p.first_name, p.last_name].filter(Boolean).join(' '))
    if (approved) {
        await Promise.allSettled(profiles.map((profile, i) => sendApprovalEmail(profile.email, names[i])))
    }

    const event = bulk
        ? (approved ? 'อนุมัติบัญชีกลุ่ม' : 'ปฏิเสธบัญชีกลุ่ม') + ' (' + profiles.length + ' คน)'
        : approved ? 'บัญชีได้รับการอนุมัติ' : 'บัญชีถูกปฏิเสธ'
    const recipients = profiles.flatMap(p => p.user_id ? [p.user_id] : [])
    await Promise.allSettled([
        sendDiscordNotification(
            (approved ? '✅' : '❌') + ' **' + event + '**\nผู้ใช้: ' +
            (bulk ? names.join(', ') : names[0] + ' (' + profiles[0].email + ')') +
            '\nโดย: ' + (actorEmail || 'Staff'),
            'auth'
        ),
        ...(recipients.length ? [sendWeLPRUNotification({
            userIds: recipients,
            title: approved ? 'บัญชีได้รับการอนุมัติ 🎉' : 'บัญชีไม่ผ่านการอนุมัติ ❌',
            body: approved
                ? 'บัญชีของคุณผ่านการอนุมัติ คุณสามารถเริ่มใช้งานฟีเจอร์ยืมและจองอุปกรณ์ได้ทันที'
                : 'บัญชีของคุณไม่ผ่านการอนุมัติสิทธิ์การใช้งาน กรุณาติดต่อผู้ดูแลระบบ',
        })] : []),
    ])
}

function revalidateAccountLists() {
    revalidatePath('/admin/users')
    revalidatePath('/staff/users')
    revalidatePath('/admin')
}

export async function updateUserStatus(
    account: AccountStatusSnapshot,
    newStatus: AccountStatus,
    rejectReason?: string
) {
    const parsed = updateUserStatusSchema.safeParse({ account, newStatus, rejectReason })
    if (!parsed.success) return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    const { user, profile, error } = await requireStaff()
    if (error || !user || !profile) return { error: error || 'ไม่มีสิทธิ์ดำเนินการ' }
    if (parsed.data.account.userId === user.id) return { error: 'ไม่สามารถเปลี่ยนสถานะบัญชีของตัวเองได้' }

    const result = await applyAccountStatus(createAdminClient(), parsed.data.account, newStatus,
        { id: user.id, role: profile.role }, parsed.data.rejectReason)
    if (!result.user) return { error: result.error }

    await notifyAccountStatus([result.user], newStatus, user.email)
    revalidateAccountLists()
    return { success: true }
}

// Each RPC commits independently. Preserve input order when matching failures.
async function inBatches<T, R>(items: T[], apply: (item: T) => Promise<R>) {
    const results: PromiseSettledResult<Awaited<R>>[] = []
    for (let start = 0; start < items.length; start += 8) {
        results.push(...await Promise.allSettled(items.slice(start, start + 8).map(apply)))
    }
    return results
}

type ReviewTarget = { userId: string; requestId: string }
type ReviewResult = { error: string } | { count: number; failures: { userId: string; error: string }[] }
const approvalList = reviewBorrowerTypeSchema.pick({ userId: true, requestId: true })
    .array().min(1).max(reviewPageSize)

async function decideTypes(items: ReviewTarget[], approve: boolean, reason?: string): Promise<ReviewResult> {
    const { user, error } = await requireAdmin()
    if (error || !user) return { error: error || 'เฉพาะผู้ดูแลระบบเท่านั้น' }

    const client = createAdminClient()
    const results = await inBatches(items, async item => {
        const { data, error } = await client.rpc('review_borrower_type_request', {
            p_profile_id: item.userId,
            p_request_id: item.requestId,
            p_actor_id: user.id,
            p_approve: approve,
            p_approve_account: false,
            p_expected_status: approve ? 'approved' : null,
            p_reject_reason: reason || null,
        }).single()
        if (error?.code === 'PT409') return 'คำขอเปลี่ยนหรือกำลังถูกแก้ไข กรุณาตรวจอีกครั้ง'
        return error || !data ? 'ตรวจสอบผลไม่ได้ กรุณาโหลดข้อมูลใหม่' : null
    })
    const failures = results.flatMap((result, i) => {
        const message = result.status === 'fulfilled' ? result.value : 'ตรวจสอบผลไม่ได้ กรุณาโหลดข้อมูลใหม่'
        return message ? [{ userId: items[i].userId, error: message }] : []
    })
    revalidateAccountLists()
    return { count: items.length - failures.length, failures }
}

export async function approveBorrowerTypeRequests(requests: ReviewTarget[]): Promise<ReviewResult> {
    const parsed = approvalList.safeParse(requests)
    if (!parsed.success) return { error: 'รายการคำขอไม่ถูกต้อง' }
    const items = parsed.data
    if (new Set(items.map(item => item.userId.toLowerCase())).size !== items.length ||
        new Set(items.map(item => item.requestId.toLowerCase())).size !== items.length) {
        return { error: 'มีผู้ใช้หรือคำขอซ้ำในรายการที่เลือก' }
    }
    return decideTypes(items, true)
}

export async function reviewBorrowerTypeRequest(
    userId: string,
    requestId: string,
    decision: 'approve' | 'reject',
    rejectReason?: string,
) {
    const parsed = reviewBorrowerTypeSchema.safeParse({ userId, requestId, decision, rejectReason })
    if (!parsed.success) return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    const result = await decideTypes([parsed.data], parsed.data.decision === 'approve', parsed.data.rejectReason)
    if ('error' in result) return { error: result.error }
    if (result.failures.length) return { error: result.failures[0].error }
    return { success: true }
}

export async function updateUserRole(userId: string, newRole: 'admin' | 'staff' | 'user') {
    // 1. Zod Validation
    const parsed = updateUserRoleSchema.safeParse({ userId, newRole })
    if (!parsed.success) {
        return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }
    }

    // 2. Check Admin Permission
    const auth = await requireAdmin()
    if (auth.error) return { error: auth.error }

    // Prevent self-role modification
    if (userId === auth.user!.id) {
        return { error: 'ไม่สามารถเปลี่ยนสิทธิ์การเข้าถึงของตัวเองได้' }
    }

    const adminClient = createAdminClient()

    // 3. Update Role
    const { error } = await adminClient
        .from('profiles')
        .update({ role: newRole })
        .eq('id', userId)

    if (error) return { error: error.message }

    revalidatePath('/admin/users')
    return { success: true }
}

// Each profile is committed independently and only successful rows are notified.
export async function updateMultipleUserStatus(
    accounts: AccountStatusSnapshot[],
    newStatus: AccountStatus,
) {
    const parsed = bulkUpdateUserStatusSchema.safeParse({ accounts, newStatus })
    if (!parsed.success) return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }

    const { user, profile, error } = await requireStaff()
    if (error || !user || !profile) return { error: error || 'ไม่มีสิทธิ์ดำเนินการ' }
    if (parsed.data.accounts.some(account => account.userId === user.id)) {
        return { error: 'ไม่สามารถเปลี่ยนสถานะบัญชีของตัวเองในรายการกลุ่มได้' }
    }

    const unique = new Map(parsed.data.accounts.map(account => [account.userId, account]))
    if (unique.size !== parsed.data.accounts.length) return { error: 'มีผู้ใช้ซ้ำในรายการที่เลือก' }

    const client = createAdminClient()
    const updated: NotificationProfile[] = []
    const failures: { userId: string; error: string }[] = []
    const actor = { id: user.id, role: profile.role }
    const results = await inBatches(parsed.data.accounts, account => applyAccountStatus(client, account, newStatus, actor))
    results.forEach((result, i) => {
        if (result.status === 'fulfilled' && result.value.user) {
            updated.push(result.value.user)
        } else {
            failures.push({
                userId: parsed.data.accounts[i].userId,
                error: result.status === 'fulfilled' ? result.value.error || staleAccount : 'ไม่สามารถบันทึกผลได้',
            })
        }
    })

    await notifyAccountStatus(updated, newStatus, user.email, true)
    revalidateAccountLists()
    return { success: failures.length === 0, count: updated.length, failures }
}

// Update user profile information
export async function updateUserProfile(
    userId: string,
    data: {
        first_name?: string
        last_name?: string
        title?: string
        phone_number?: string
        department_id?: string | null
        user_id?: string
    }
) {
    // 1. Zod Validation
    const parsed = updateUserProfileSchema.safeParse({
        userId,
        firstName: data.first_name,
        lastName: data.last_name,
        title: data.title,
        phoneNumber: data.phone_number,
        departmentId: data.department_id,
        user_id: data.user_id
    })

    if (!parsed.success) {
        return { error: parsed.error.issues[0]?.message || 'ข้อมูลไม่ถูกต้อง' }
    }

    // 2. Check Admin Permission
    const auth = await requireAdmin()
    if (auth.error) return { error: auth.error }

    const adminClient = createAdminClient()

    // 3. Update Profile
    const { error } = await adminClient
        .from('profiles')
        .update({
            first_name: data.first_name,
            last_name: data.last_name,
            title: data.title,
            phone_number: data.phone_number,
            department_id: data.department_id,
            user_id: data.user_id,
            updated_at: new Date().toISOString()
        })
        .eq('id', userId)

    if (error) return { error: error.message }

    revalidatePath('/admin/users')
    return { success: true }
}

export async function closeUserAccount(userId: string) {
    const parsed = uuidSchema.safeParse(userId)
    if (!parsed.success) return { success: false, error: 'ID ผู้ใช้ไม่ถูกต้อง' }

    const { user, error: authError } = await requireAdmin()
    if (!user || authError) return { success: false, error: authError || 'ไม่มีสิทธิ์ดำเนินการ' }
    if (user.id === parsed.data) return { success: false, error: 'ไม่สามารถปิดบัญชีของตัวเองได้' }

    const { error } = await createAdminClient().rpc('close_user_account', {
        p_user_id: parsed.data,
        p_actor_id: user.id,
    })
    if (error) return { success: false, error: 'ปิดบัญชีไม่สำเร็จ กรุณาโหลดข้อมูลใหม่' }

    revalidateAccountLists()
    return { success: true }
}

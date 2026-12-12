import { createClient } from '@/lib/supabase/server'
import type { Database } from '@/supabase/types'
import type { User } from '@supabase/supabase-js'

type Profile = Database['public']['Tables']['profiles']['Row']
export type AuthProfile = Pick<Profile, 'id' | 'role' | 'status' | 'first_name' | 'last_name' | 'email'>
type Borrower = AuthProfile & Pick<Profile, 'user_id' | 'user_type'> & { departments: { name: string } | null }
type Client = Awaited<ReturnType<typeof createClient>>

const denied = (error: string) => ({ error, user: null, profile: null, supabase: null })
export type AuthGuardResult<T = AuthProfile> =
    | { error: null; user: User; profile: T; supabase: Client }
    | ReturnType<typeof denied>

const fields = 'id, role, status, first_name, last_name, email'

async function authenticate<T extends AuthProfile>(columns: string): Promise<AuthGuardResult<T>> {
    try {
        const supabase = await createClient()
        const { data: { user }, error } = await supabase.auth.getUser()
        if (error || !user) return denied('Unauthorized: กรุณาเข้าสู่ระบบ')

        const { data: profile, error: readError } = await supabase.from('profiles')
            .select(columns).eq('id', user.id).single<T>()
        if (readError || !profile) return denied('Unauthorized: ไม่พบข้อมูลผู้ใช้')
        return { user, profile, supabase, error: null }
    } catch {
        return denied('Unauthorized: เกิดข้อผิดพลาดในการตรวจสอบสิทธิ์')
    }
}

export function requireAuth() {
    return authenticate<AuthProfile>(fields)
}

async function requireOperator(adminOnly: boolean) {
    const auth = await requireAuth()
    if (!auth.profile) return auth
    const { role, status } = auth.profile
    if (role !== 'admin' && (adminOnly || role !== 'staff')) {
        return denied(adminOnly
            ? 'Forbidden: ต้องการสิทธิ์ผู้ดูแลระบบ (Admin)'
            : 'Forbidden: ต้องการสิทธิ์เจ้าหน้าที่ (Staff) หรือสูงกว่า')
    }
    if (status !== 'approved') return denied('Forbidden: บัญชีของคุณยังไม่ได้รับการอนุมัติ')
    return { ...auth, profile: { ...auth.profile, role } } as const
}

export function requireAdmin() {
    return requireOperator(true)
}

export function requireStaff() {
    return requireOperator(false)
}

// Only booking actions need the department and notification recipient.
export async function requireApprovedBorrower() {
    const auth = await authenticate<Borrower>(fields + ', user_type, user_id, departments(name)')
    if (!auth.profile) return auth
    if (auth.profile.status !== 'approved') {
        return denied('บัญชีของคุณยังไม่ได้รับการอนุมัติ กรุณารอการตรวจสอบจากเจ้าหน้าที่')
    }
    const { user_type } = auth.profile
    if (!user_type) return denied('ประเภทผู้ยืมยังไม่ได้รับการอนุมัติ กรุณาติดต่อผู้ดูแลระบบหรือส่งคำขอในหน้าโปรไฟล์')
    return { ...auth, profile: { ...auth.profile, user_type } }
}

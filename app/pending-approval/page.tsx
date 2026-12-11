import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import PendingApprovalClient from './PendingApprovalClient'
import { getAuthReturnPath, withAuthReturn } from '@/lib/auth-return'
import { hasRegistrationContact, isBorrowerType } from '@/lib/borrower-type'

export const metadata = {
    title: 'รอการอนุมัติ | ระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์',
}

export default async function PendingApprovalPage({ searchParams }: { searchParams: Promise<{ redirect?: string }> }) {
    const returnPath = getAuthReturnPath((await searchParams).redirect)
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    
    if (!user) redirect(withAuthReturn('/login', returnPath))
    
    // Fetch profile on server — no client waterfall
    const { data: profile } = await supabase
        .from('profiles')
        .select('*, departments(name)')
        .eq('id', user.id)
        .single()
    
    const hasTypeSubmission = profile && [profile.user_type, profile.pending_user_type, profile.rejected_user_type].some(isBorrowerType)
    const isProfileIncomplete = !profile || !hasRegistrationContact(profile) || !hasTypeSubmission
    if (isProfileIncomplete) redirect(withAuthReturn('/register/complete-profile', returnPath))
    if (profile.status === 'approved') redirect(profile.user_type ? returnPath || '/' : '/profile')
    
    return <PendingApprovalClient initialProfile={profile} returnPath={returnPath} />
}

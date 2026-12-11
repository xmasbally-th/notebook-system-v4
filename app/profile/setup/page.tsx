import { redirect } from 'next/navigation'
import { getAuthReturnPath, withAuthReturn } from '@/lib/auth-return'

export default async function ProfileSetupPage({
    searchParams
}: {
    searchParams: Promise<{ redirect?: string }>
}) {
    const returnPath = getAuthReturnPath((await searchParams).redirect)
    redirect(withAuthReturn('/register/complete-profile', returnPath))
}

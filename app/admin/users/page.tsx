import { Suspense } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import UserTable from './user-table'
import AdminPageHeader from '@/components/admin/AdminPageHeader'
import { Users, UserCheck, Clock, UserX } from 'lucide-react'

const reviewPageSize = 25
const reviewHref = (page = 1) => `/admin/users?view=borrower-types${page > 1 ? `&page=${page}` : ''}`

// Skeleton for the stats cards while data loads
function StatCardSkeleton() {
    return (
        <div className="bg-white rounded-xl p-4 border border-gray-100 shadow-sm animate-pulse">
            <div className="flex items-center gap-3">
                <div className="w-9 h-9 bg-gray-100 rounded-lg" />
                <div>
                    <div className="h-7 w-10 bg-gray-200 rounded mb-1" />
                    <div className="h-3 w-20 bg-gray-100 rounded" />
                </div>
            </div>
        </div>
    )
}

// Skeleton for table
function TableSkeleton() {
    return (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden animate-pulse">
            <div className="p-4 border-b border-gray-100">
                <div className="h-10 bg-gray-100 rounded-xl w-full" />
            </div>
            {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="px-6 py-4 border-b border-gray-50 flex items-center gap-4">
                    <div className="w-10 h-10 bg-gray-100 rounded-full flex-shrink-0" />
                    <div className="flex-1 space-y-2">
                        <div className="h-4 bg-gray-100 rounded w-40" />
                        <div className="h-3 bg-gray-50 rounded w-56" />
                    </div>
                    <div className="h-6 w-20 bg-gray-100 rounded-full" />
                    <div className="h-8 w-24 bg-gray-100 rounded-lg" />
                </div>
            ))}
        </div>
    )
}

async function UsersContent({ reviewPage }: { reviewPage: number | null }) {
    const supabase = await createClient()

    const userQuery = supabase.from('profiles' as any)
        .select('id, email, first_name, last_name, title, role, status, user_type, pending_user_type, legacy_user_type, user_type_request_id, rejected_user_type, phone_number, avatar_url, created_at, department_id, user_id, departments(name)',
            reviewPage ? { count: 'exact' } : undefined)
    const userList = reviewPage
        ? userQuery
            .not('user_type_request_id', 'is', null)
            .not('pending_user_type', 'is', null)
            .order('user_type_requested_at', { ascending: true })
            .order('id', { ascending: true })
            .range((reviewPage - 1) * reviewPageSize, reviewPage * reviewPageSize - 1)
        : userQuery.order('created_at', { ascending: false })

    // Fetch user list and active departments in parallel (Auth and Admin check is already handled by app/admin/layout.tsx)
    const [usersRes, deptsRes] = await Promise.all([
        userList,
        supabase
            .from('departments' as any)
            .select('id, name, is_active')
            .eq('is_active', true)
            .order('name')
    ])

    if (usersRes.error) {
        if (reviewPage && reviewPage > 1 && usersRes.error.code === 'PGRST103') redirect(reviewHref())
        return <div className="p-8 text-red-500">Error loading users: {usersRes.error.message}</div>
    }

    const users = usersRes.data
    const departments = deptsRes.data || []

    if (reviewPage) {
        const total = usersRes.count ?? 0
        const lastPage = Math.max(1, Math.ceil(total / reviewPageSize))
        if (reviewPage > lastPage) redirect(reviewHref(lastPage))
        return (
            <>
                <UserTable users={users || []} departments={departments} typeReviewQueue />
                <nav aria-label="หน้าคำขอประเภทผู้ยืม" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-gray-700">
                    <p>หน้า {reviewPage} จาก {lastPage} · รอตรวจ {total} คำขอ</p>
                    <div className="flex gap-2">
                        {reviewPage > 1 && (
                            <Link href={reviewHref(reviewPage - 1)} className="rounded-lg border border-gray-300 px-3 py-2 hover:bg-gray-50">
                                ก่อนหน้า
                            </Link>
                        )}
                        {reviewPage < lastPage && (
                            <Link href={reviewHref(reviewPage + 1)} className="rounded-lg border border-gray-300 px-3 py-2 hover:bg-gray-50">
                                ถัดไป
                            </Link>
                        )}
                    </div>
                </nav>
            </>
        )
    }

    // Calculate stats
    const pendingCount = users?.filter((u: any) => u.status === 'pending').length || 0
    const approvedCount = users?.filter((u: any) => u.status === 'approved').length || 0
    const rejectedCount = users?.filter((u: any) => u.status === 'rejected').length || 0
    const totalCount = users?.length || 0

    return (
        <>
            {/* Stats Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                <div className="bg-white rounded-xl p-4 border border-gray-100 shadow-sm">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-blue-50 rounded-lg">
                            <Users className="w-5 h-5 text-blue-600" />
                        </div>
                        <div>
                            <p className="text-2xl font-bold text-gray-900">{totalCount}</p>
                            <p className="text-xs text-gray-500">ผู้ใช้ทั้งหมด</p>
                        </div>
                    </div>
                </div>
                <div className={`bg-white rounded-xl p-4 border shadow-sm ${pendingCount > 0 ? 'border-orange-200 ring-2 ring-orange-100' : 'border-gray-100'}`}>
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-orange-50 rounded-lg">
                            <Clock className="w-5 h-5 text-orange-600" />
                        </div>
                        <div>
                            <p className="text-2xl font-bold text-orange-600">{pendingCount}</p>
                            <p className="text-xs text-gray-500">รออนุมัติ</p>
                        </div>
                    </div>
                </div>
                <div className="bg-white rounded-xl p-4 border border-gray-100 shadow-sm">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-green-50 rounded-lg">
                            <UserCheck className="w-5 h-5 text-green-600" />
                        </div>
                        <div>
                            <p className="text-2xl font-bold text-green-600">{approvedCount}</p>
                            <p className="text-xs text-gray-500">อนุมัติแล้ว</p>
                        </div>
                    </div>
                </div>
                <div className="bg-white rounded-xl p-4 border border-gray-100 shadow-sm">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-red-50 rounded-lg">
                            <UserX className="w-5 h-5 text-red-600" />
                        </div>
                        <div>
                            <p className="text-2xl font-bold text-red-600">{rejectedCount}</p>
                            <p className="text-xs text-gray-500">ถูกปฏิเสธ</p>
                        </div>
                    </div>
                </div>
            </div>

            <UserTable users={users || []} departments={departments} />
        </>
    )
}

function PageSkeleton() {
    return (
        <>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                <StatCardSkeleton />
                <StatCardSkeleton />
                <StatCardSkeleton />
                <StatCardSkeleton />
            </div>
            <TableSkeleton />
        </>
    )
}

export default async function AdminUsersPage({
    searchParams,
}: { searchParams: Promise<{ view?: string; page?: string }> }) {
    const { view, page } = await searchParams
    const parsedPage = Number(page)
    const requestedPage = Number.isSafeInteger(parsedPage) && parsedPage > 0
        && Number.isSafeInteger(parsedPage * reviewPageSize) ? parsedPage : 1
    const reviewPage = view === 'borrower-types' ? requestedPage : null
    return (
        <>
            <AdminPageHeader title="จัดการผู้ใช้" subtitle="อนุมัติผู้ใช้ใหม่และจัดการสิทธิ์การเข้าถึง" />
            <nav aria-label="มุมมองจัดการผู้ใช้" className="mb-5 flex flex-wrap gap-2">
                <Link href="/admin/users" aria-current={reviewPage ? undefined : 'page'}
                    className={`rounded-xl border px-3 py-2 text-sm font-medium ${reviewPage ? 'border-gray-200 text-gray-700' : 'border-blue-200 bg-blue-50 text-blue-800'}`}>
                    บัญชีผู้ใช้
                </Link>
                <Link href={reviewHref()} aria-current={reviewPage ? 'page' : undefined}
                    className={`rounded-xl border px-3 py-2 text-sm font-medium ${reviewPage ? 'border-blue-200 bg-blue-50 text-blue-800' : 'border-gray-200 text-gray-700'}`}>
                    คำขอประเภทผู้ยืม
                </Link>
            </nav>
            <Suspense fallback={<PageSkeleton />}>
                <UsersContent reviewPage={reviewPage} />
            </Suspense>
        </>
    )
}

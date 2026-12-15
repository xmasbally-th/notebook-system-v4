import Link from 'next/link'
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth-guard'
import { BORROWER_TYPES, BORROWER_TYPE_LABELS, type BorrowerType } from '@/lib/borrower-type'
import { reviewHref, reviewPageSize, type ReviewRow } from './review'
import ReviewList from './review-list'

type Profile = Omit<ReviewRow, 'missingUserId'> & { user_id: string | null }
const fields = 'id,first_name,last_name,email,user_id,status,user_type,legacy_user_type,pending_user_type,user_type_request_id,departments(name),history:loanRequests!fk_loanrequests_profiles(start_date)'
const pageLink = 'rounded-lg border border-gray-300 px-3 py-2 hover:bg-gray-50'

export default async function ReviewQueue({ page, type }: { page: number; type?: BorrowerType }) {
    const { supabase } = await requireAdmin()
    if (!supabase) redirect('/')
    const current = page > 0 && Number.isSafeInteger(page) && Number.isSafeInteger(page * reviewPageSize) ? page : 1
    const pending = (head = false) => supabase.from('profiles')
        .select(head ? 'id' : fields, { count: 'exact', head })
        .not('user_type_request_id', 'is', null)
        .not('pending_user_type', 'is', null)

    // Left embed keeps applicants with no prior loans. Only return the latest
    // regular handoff date, never a guest loan attributed to the operator.
    const rows = pending()
        .in('history.status', ['approved', 'returned'])
        .eq('history.is_external_borrower', false)
        .order('start_date', { referencedTable: 'history', ascending: false, nullsFirst: false })
        .limit(1, { referencedTable: 'history' })
        .order('user_type_requested_at')
        .order('id')
        .range((current - 1) * reviewPageSize, current * reviewPageSize - 1)

    if (type) rows.eq('pending_user_type', type)
    const [requests, all] = await Promise.all([
        rows.returns<Profile[]>(),
        type ? pending(true) : null,
    ])
    if (requests.error) {
        if (current > 1 && requests.error.code === 'PGRST103') redirect(reviewHref(1, type))
        return <p role="alert" className="py-6 text-red-700">โหลดคำขอไม่สำเร็จ กรุณาลองใหม่</p>
    }
    // Only the missing-ID flag belongs in the client-side review list.
    const reviewRows = requests.data.map(({ user_id, ...row }) => ({ ...row, missingUserId: !user_id?.trim() }))
    const total = requests.count ?? 0
    const lastPage = Math.max(1, Math.ceil(total / reviewPageSize))
    if (current > lastPage) redirect(reviewHref(lastPage, type))

    return (
        <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <nav aria-label="กรองตามประเภทที่ขอ" className="flex flex-wrap gap-2 text-sm">
                    {[undefined, ...BORROWER_TYPES].map(option => (
                        <Link key={option ?? 'all'} href={reviewHref(1, option)} prefetch={false}
                            aria-current={option === type ? 'page' : undefined}
                            className={`rounded-full px-3 py-2 ${option === type ? 'bg-blue-700 text-white' : 'bg-gray-100 text-gray-700 hover:bg-blue-50'}`}>
                            {option ? BORROWER_TYPE_LABELS[option] : 'ทั้งหมด'}
                        </Link>
                    ))}
                </nav>
                <p className="text-sm font-medium text-gray-800">
                    {type && all?.count != null && <>รอตรวจทั้งหมด {all.count} คำขอ · </>}
                    {type ? BORROWER_TYPE_LABELS[type] : 'รอตรวจทั้งหมด'} {total} คำขอ
                </p>
            </div>
            <ReviewList key={reviewHref(current, type)} rows={reviewRows} />
            <nav aria-label="หน้าคำขอประเภทผู้ยืม" className="mt-4 flex items-center justify-between gap-3 text-sm text-gray-700">
                <p>หน้า {current} จาก {lastPage}</p>
                <div className="flex gap-2">
                    {current > 1 && <Link href={reviewHref(current - 1, type)} className={pageLink}>ก่อนหน้า</Link>}
                    {current < lastPage && <Link href={reviewHref(current + 1, type)} className={pageLink}>ถัดไป</Link>}
                </div>
            </nav>
        </>
    )
}

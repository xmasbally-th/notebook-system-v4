import type { BorrowerType } from '@/lib/borrower-type'
import type { AccountStatus } from '@/lib/schemas/profileSchema'

export const reviewPageSize = 25
export const missingIdNotice = 'ยังขาดรหัสนักศึกษาหรือบุคลากร ต้องกรอกก่อนใช้งาน'

export function reviewHref(page = 1, type?: BorrowerType) {
    return '/admin/users?view=borrower-types'
        + (type ? '&type=' + type : '')
        + (page > 1 ? '&page=' + page : '')
}

export type ReviewRow = {
    id: string
    first_name: string | null
    last_name: string | null
    email: string
    missingUserId: boolean
    status: AccountStatus
    user_type: BorrowerType | null
    legacy_user_type: BorrowerType | null
    pending_user_type: BorrowerType
    user_type_request_id: string
    departments: { name: string } | null
    history: { start_date: string }[]
}

export function applicantName(row: ReviewRow) {
    return [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email
}

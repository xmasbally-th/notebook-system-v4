export const BORROWER_TYPES = ['student', 'lecturer', 'staff'] as const

export type BorrowerType = typeof BORROWER_TYPES[number]

export const BORROWER_TYPE_LABELS: Record<BorrowerType, string> = {
    student: 'นักศึกษา',
    lecturer: 'อาจารย์',
    staff: 'บุคลากร'
}

export function isBorrowerType(value: unknown): value is BorrowerType {
    return BORROWER_TYPES.some(type => type === value)
}

type ContactProfile = {
    first_name?: string | null
    last_name?: string | null
    phone_number?: string | null
    title?: string | null
    department_id?: string | null
    user_id?: string | null
}

export function hasRegistrationContact(profile: ContactProfile) {
    return Boolean(
        profile.first_name && profile.last_name && profile.phone_number &&
        profile.title && profile.department_id && profile.user_id
    )
}

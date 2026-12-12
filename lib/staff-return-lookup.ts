export type StaffReturnLoan = {
    id: string
    end_date: string
    reason: string | null
    equipment: { id: string; equipment_number: string; name: string }
    profiles: { first_name: string | null; last_name: string | null } | null
}

export function selectStaffReturnMatches<T>(loans: T[], exact: boolean) {
    if (exact && loans.length === 1) return { kind: 'exact', loan: loans[0] } as const
    if (loans.length > 0) return { kind: 'choices', loans } as const
    return { kind: 'empty' } as const
}

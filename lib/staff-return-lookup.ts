type EquipmentCode = { value: string; isId: boolean }

export type StaffReturnLoan = {
    id: string
    end_date: string
    reason: string | null
    equipment: { id: string; equipment_number: string; name: string }
    profiles: { first_name: string | null; last_name: string | null } | null
}

const equipmentIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const equipmentPathPattern = /\/(?:equipment|eq)\/([^/?#]+)(?=[/?#]|$)/

export function parseStaffReturnCode(rawCode: unknown): EquipmentCode | null {
    if (typeof rawCode !== 'string' || rawCode.length > 2048) return null
    const raw = rawCode.trim()
    const encoded = raw.match(equipmentPathPattern)?.[1]
    try {
        const value = (encoded ? decodeURIComponent(encoded) : raw).trim().replace(/^#\s*/, '')
        if (!value || value.length > 128) return null
        return { value, isId: equipmentIdPattern.test(value) }
    } catch {
        return null
    }
}

export function staffReturnCodePattern(code: string, exact: boolean) {
    const literal = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return exact ? '^' + literal + '$' : literal
}

export function selectStaffReturnMatches<T>(loans: T[], exact: boolean) {
    if (exact && loans.length === 1) return { kind: 'exact', loan: loans[0] } as const
    if (loans.length > 0) return { kind: 'choices', loans } as const
    return { kind: 'empty' } as const
}

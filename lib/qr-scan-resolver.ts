type EquipmentCode = { value: string; isId: boolean }

export const equipmentIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const equipmentPathPattern = /\/(?:equipment|eq)\/([^/?#]+)(?=[/?#]|$)/

export function parseEquipmentCode(rawCode: unknown): EquipmentCode | null {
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

export function equipmentNumberPattern(code: string, exact: boolean) {
    const literal = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return exact ? '^' + literal + '$' : literal
}

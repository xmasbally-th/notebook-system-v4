import { createHmac, timingSafeEqual } from 'node:crypto'

const TOKEN_EXPIRY_MS = 20 * 60 * 1000
const tokenFormat = /^(?:eq_([^_]+)|cnt)_(\d+)_([a-f0-9]{16})$/

// Preserve the token format used by the rollback build. Never sign with a default key.
function signature(timestamp: number, equipmentId?: string) {
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!secret) return null
    const payload = equipmentId ? `equipment:${equipmentId}:${timestamp}` : `counter:${timestamp}`
    return createHmac('sha256', secret).update(payload).digest('hex').slice(0, 16)
}

export function generateCounterToken(equipmentId?: string) {
    const timestamp = Date.now()
    const mac = signature(timestamp, equipmentId)
    if (!mac) return null
    return `${equipmentId ? 'eq_' + equipmentId : 'cnt'}_${timestamp}_${mac}`
}

export function verifyCounterToken(token: unknown, equipmentId: string): token is string {
    if (typeof token !== 'string') return false
    const match = tokenFormat.exec(token)
    if (!match) return false
    const [, target, time, mac] = match
    if (target && target !== equipmentId) return false

    const age = Date.now() - Number(time)
    if (age < 0 || age > TOKEN_EXPIRY_MS) return false
    const expected = signature(Number(time), target)
    return expected !== null && timingSafeEqual(Buffer.from(mac), Buffer.from(expected))
}

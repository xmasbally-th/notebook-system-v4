import { createHash, timingSafeEqual } from 'node:crypto'

function digest(value: string) {
    return createHash('sha256').update(value).digest()
}

export function authorizeJob(request: Request, secret: string | undefined) {
    if (!secret?.trim()) return Response.json({ error: 'Job unavailable' }, { status: 503 })
    const authorization = request.headers.get('authorization') || ''
    if (!timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }
    return null
}

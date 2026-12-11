const VALIDATION_ORIGIN = 'https://notebook.invalid'

export function getAuthReturnPath(value: unknown): string | null {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null

    try {
        const target = new URL(value, VALIDATION_ORIGIN)
        const path = decodeURIComponent(target.pathname)
        if (target.origin !== VALIDATION_ORIGIN || path.startsWith('//') || path.includes('\\') ||
            /^\/(?:login|auth|pending-approval|profile\/setup|register\/complete-profile)(?:\/|$)/.test(path)) {
            return null
        }

        return target.pathname + target.search + target.hash
    } catch {
        return null
    }
}

export function withAuthReturn(path: string, returnPath: string | null | undefined): string {
    const safePath = getAuthReturnPath(returnPath)
    return safePath ? `${path}?${new URLSearchParams({ redirect: safePath })}` : path
}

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

export function isEquipmentLink(pathname: string): boolean {
    return /^\/(?:eq|equipment)\/[^/]+$/.test(pathname)
}

// Read the current URL rather than shared browser storage. Each tab owns its destination.
export function getSessionReturnPath({ pathname, search }: Pick<URL, 'pathname' | 'search'>): string | null {
    if (isEquipmentLink(pathname)) return getAuthReturnPath(pathname + search)
    const params = new URLSearchParams(search)
    return getAuthReturnPath(params.get('redirect')) ||
        (pathname === '/login' ? getAuthReturnPath(params.get('next')) : null)
}

export function isOAuthVerifierCookie(name: string): boolean {
    return /-code-verifier(?:\.\d+)?$/.test(name)
}

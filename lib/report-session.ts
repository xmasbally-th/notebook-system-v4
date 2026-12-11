type AuthSession = { user: { id: string }; access_token: string }

export interface ReportSession {
    userId: string
    queryKey: readonly ['admin-report', number]
    signal: AbortSignal
    readToken: () => Promise<string>
}

let nextReportSession = 0

export function observeReportSession(
    readSession: () => Promise<AuthSession | null>,
    onChange: (session: ReportSession | null) => void,
    removeQueries: (key: ReportSession['queryKey']) => void
) {
    let active: ReportSession | null = null
    let controller: AbortController | null = null
    let observedToken: string | undefined

    function dispose() {
        controller?.abort()
        if (active) removeQueries(active.queryKey)
        active = null
        controller = null
        observedToken = undefined
    }

    function update(event: string, session: AuthSession | null) {
        if (session && active?.userId === session.user.id &&
            (event !== 'SIGNED_IN' || observedToken === session.access_token)) {
            observedToken = session.access_token
            return
        }

        dispose()
        if (!session || event === 'SIGNED_OUT') {
            onChange(null)
            return
        }

        controller = new AbortController()
        observedToken = session.access_token
        const { signal } = controller
        const userId = session.user.id
        let pending: Promise<string> | undefined
        const sessionChanged = () => new Error('เซสชันเปลี่ยนไป กรุณาเปิดรายงานใหม่')

        active = {
            userId,
            queryKey: ['admin-report', ++nextReportSession],
            signal,
            async readToken() {
                if (signal.aborted) throw sessionChanged()
                pending ??= readSession().then(current => {
                    if (signal.aborted || current?.user.id !== userId || current.access_token !== observedToken) {
                        throw sessionChanged()
                    }
                    return current.access_token
                }).finally(() => { pending = undefined })
                return pending
            }
        }
        onChange(active)
    }

    return { update, dispose }
}

const reportPageSize = 1000

export async function fetchReportRows<T extends unknown[]>(
    baseUrl: string, endpoint: string, headers: HeadersInit, signal?: AbortSignal
): Promise<T> {
    const url = new URL(`${baseUrl.replace(/\/$/, '')}/rest/v1/${endpoint}`)
    const order = url.searchParams.get('order')
    // All report resources have a unique id. It makes tied names/timestamps stable across pages.
    if (!order) url.searchParams.set('order', 'id.asc')
    else if (!order.split(',').some(term => term === 'id' || term.startsWith('id.'))) {
        url.searchParams.set('order', `${order},id.asc`)
    }
    url.searchParams.set('limit', String(reportPageSize))

    const firstPageHeaders = new Headers(headers)
    firstPageHeaders.set('Prefer', 'count=estimated')
    const rows: unknown[] = []

    for (;;) {
        const offset = rows.length
        url.searchParams.set('offset', String(offset))
        const response = await fetch(url, { headers: offset === 0 ? firstPageHeaders : headers, signal })
        if (!response.ok) {
            const details = await response.text()
            throw new Error(`Failed to fetch ${endpoint}: ${details || response.statusText}`)
        }
        const page: unknown = await response.json()
        if (!Array.isArray(page)) throw new Error(`Failed to fetch ${endpoint}: expected a list`)
        if (page.length === 0) return rows as T

        const range = /^(\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers.get('Content-Range') ?? '')
        if (range && (Number(range[1]) !== offset || Number(range[2]) + 1 !== offset + page.length)) {
            throw new Error(`Failed to fetch ${endpoint}: unexpected page range`)
        }
        rows.push(...page)

        // With count=estimated, PostgREST counts up to db-max-rows + 1 before
        // estimating. A first-page count that matches its rows certifies completion.
        // Once paginating, estimates and short pages cannot establish the end.
        if (offset === 0 && range && Number(range[3]) === rows.length) return rows as T
    }
}

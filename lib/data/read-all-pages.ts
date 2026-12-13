type Page<T> = { data: T[] | null; count: number | null; error: unknown }

// Use a stable order ending in the primary key. The server may cap pages below the requested size.
export async function readAllPages<T>(read: (from: number, to: number) => PromiseLike<Page<T>>) {
    const rows: T[] = []
    for (;;) {
        const { data, count, error } = await read(rows.length, rows.length + 499)
        if (error) throw error
        if (!data || count == null || (!data.length && rows.length < count)) throw new Error('Incomplete result')
        rows.push(...data)
        if (rows.length >= count) return rows
    }
}

type CsvRecord = { values: string[]; line: number }
type CsvResult = { rows: CsvRecord[]; invalidLine?: never } | { rows?: never; invalidLine: number }

export function parseCsvRows(text: string): CsvResult {
    const input = text.replace(/^\uFEFF/, '')
    const rows: CsvRecord[] = []
    let values: string[] = []
    let field = ''
    let state: 'plain' | 'quoted' | 'closed' = 'plain'
    let line = 1
    let recordStart = 1

    function finishField() {
        values.push(state === 'closed' ? field : field.trim())
        state = 'plain'
        field = ''
    }

    function finishRecord() {
        if (values.length > 0 || state === 'closed' || field.trim()) {
            finishField()
            rows.push({ values, line: recordStart })
        }
        values = []
        field = ''
    }

    for (let i = 0; i < input.length; i++) {
        const char = input[i]
        const isNewline = char === '\r' || char === '\n'
        if (isNewline) {
            const isCrlf = char === '\r' && input[i + 1] === '\n'
            if (state === 'quoted') {
                field += isCrlf ? '\r\n' : char
            } else {
                finishRecord()
                recordStart = line + 1
            }
            if (isCrlf) i++
            line++
            continue
        }

        if (state === 'quoted') {
            if (char !== '"') {
                field += char
            } else if (input[i + 1] === '"') {
                field += '"'
                i++
            } else {
                state = 'closed'
            }
        } else if (char === ',') {
            finishField()
        } else if (state === 'closed') {
            if (char.trim()) return { invalidLine: recordStart }
        } else if (char === '"') {
            if (field.trim()) return { invalidLine: recordStart }
            field = ''
            state = 'quoted'
        } else {
            field += char
        }
    }

    if (state === 'quoted') return { invalidLine: recordStart }
    finishRecord()
    return { rows }
}

export function writeCsvRows(rows: string[][]): string {
    const encode = (cell: string) =>
        /[",\r\n]/.test(cell) || cell !== cell.trim() ? '"' + cell.replace(/"/g, '""') + '"' : cell
    return '\uFEFF' + rows.map(row => row.map(encode).join(',')).join('\r\n')
}

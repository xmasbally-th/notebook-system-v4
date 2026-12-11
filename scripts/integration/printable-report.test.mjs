import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const workspace = fileURLToPath(new URL('../../', import.meta.url))
const jiti = createJiti(import.meta.url, { jsx: true, alias: { '@': workspace } })
const { generatePrintableHTML, printReport } = await jiti.import('../../components/admin/reports/ReportPDFExport.tsx')
const dateRange = { from: new Date('2026-11-30T17:00Z'), to: new Date('2026-12-01T16:59Z') }

test('print report treats Thai names and identifiers with markup-like punctuation as text', () => {
    const html = generatePrintableHTML({
        loanStats: { total: 3 }, reservationStats: { total: 2 },
        monthlyStats: [{ month: 'ธันวาคม <รอบ A>', loans: 3, reservations: 2, returned: 0, overdue: 1 }],
        popularEquipment: [{ name: 'โน้ตบุ๊ก R&D <รุ่น A>', equipment_number: 'NB<001> & "B"', loan_count: 3, reservation_count: 2, total_usage: 5 }],
        departmentStats: [{ department: 'ฝ่าย R&D <ภาคเหนือ>', loans: 3, reservations: 2, total: 5 }],
        overdueItems: [{ user_name: 'นิด <ผู้ยืม>', equipment_name: 'กล้อง R&D', equipment_number: 'CAM<1>', end_date: '2026-12-01', days_overdue: 1 }],
        allEquipment: [{ equipment_type_id: 'category-one', status: 'ready' }],
        equipmentTypes: [{ id: 'category-one', name: "อุปกรณ์ 'พิเศษ' <รายการ>", icon: '<ไอคอน>' }],
    }, dateRange, 'equipment')

    for (const escaped of [
        'ธันวาคม &lt;รอบ A&gt;', 'โน้ตบุ๊ก R&amp;D &lt;รุ่น A&gt;', 'NB&lt;001&gt; &amp; &quot;B&quot;',
        'ฝ่าย R&amp;D &lt;ภาคเหนือ&gt;', 'นิด &lt;ผู้ยืม&gt;', 'กล้อง R&amp;D', 'CAM&lt;1&gt;',
        '&lt;ไอคอน&gt; อุปกรณ์ &#39;พิเศษ&#39; &lt;รายการ&gt;',
    ]) assert(html.includes(escaped), 'Missing escaped cell: ' + escaped)

    assert(!html.includes('<ผู้ยืม>'))
    assert(!html.includes('<ไอคอน>'))
    assert.match(html, /ช่วงเวลา: 1\/12\/2569 - 1\/12\/2569/)
})

test('opens a printable window before loading details and closes it if loading fails', async t => {
    const calls = []
    const popup = { closed: false, close() { calls.push('close') } }
    const loadData = () => {
        calls.push('load')
        return Promise.reject(new Error('fixture read failed'))
    }
    globalThis.window = { open() { calls.push('open'); return popup } }
    t.after(() => { delete globalThis.window })

    const printing = printReport(loadData, dateRange, 'overview')
    assert.deepEqual(calls, ['open', 'load'])
    await assert.rejects(printing, /โหลดข้อมูลสำหรับพิมพ์รายงานไม่สำเร็จ/)
    assert.deepEqual(calls, ['open', 'load', 'close'])
})

test('writes the prior date selection and prints after the report details arrive', async t => {
    let completeLoad
    const pending = new Promise(resolve => { completeLoad = resolve })
    let html = ''
    const calls = []
    const popup = {
        closed: false,
        document: {
            write(content) { html = content; calls.push('write') },
            close() { calls.push('document close') },
            fonts: { ready: Promise.resolve() },
        },
        print() { calls.push('print') },
    }
    globalThis.window = { open() { calls.push('open'); return popup } }
    t.after(() => { delete globalThis.window })

    const printing = printReport(() => pending, dateRange, 'overview')
    assert.deepEqual(calls, ['open'])
    completeLoad({ loanStats: { total: 123 }, reservationStats: { total: 2 } })
    await printing
    assert.deepEqual(calls, ['open', 'write', 'document close', 'print'])
    assert.match(html, /ช่วงเวลา: 1\/12\/2569 - 1\/12\/2569/)
    assert.match(html, /123 รายการ/)
})

test('sign-out closes a pending print and cannot write data that arrives later', async t => {
    const auth = new AbortController()
    const calls = []
    const popup = {
        closed: false,
        close() { this.closed = true; calls.push('close') },
        document: { write() { calls.push('write') }, close() {}, fonts: { ready: Promise.resolve() } },
        print() { calls.push('print') },
    }
    globalThis.window = { open() { calls.push('open'); return popup } }
    t.after(() => { delete globalThis.window })
    let completeLoad
    const pending = new Promise(resolve => { completeLoad = resolve })

    const printing = printReport(() => pending, dateRange, 'overview', auth.signal)
    auth.abort()
    completeLoad({ loanStats: { total: 123 }, reservationStats: { total: 2 } })
    await assert.rejects(printing, /โหลดข้อมูลสำหรับพิมพ์รายงานไม่สำเร็จ/)
    assert.deepEqual(calls, ['open', 'close'])
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)
const { getDueDate, calculateMonthlyStats, processStaffActivityLog } = await jiti.import('../../lib/reportDataProcessors.ts')
const { getDateRangePresets } = await jiti.import('../../lib/reports.ts')

test('the report uses the Bangkok due time for both specified and legacy return times', () => {
    assert.equal(getDueDate('2026-12-01', '09:30:00').toISOString(), '2026-12-01T02:30:00.000Z')
    assert.equal(getDueDate('2026-12-01', null).toISOString(), '2026-12-01T10:00:00.000Z')
})

test('report presets use Thai midnight and include the entire previous month', () => {
    const presets = getDateRangePresets(new Date('2026-12-31T17:01:00Z'))
    const bounds = label => {
        const { from, to } = presets.find(preset => preset.label === label)
        return [from.toISOString(), to.toISOString()]
    }
    assert.deepEqual(bounds('วันนี้'), ['2026-12-31T17:00:00.000Z', '2027-01-01T16:59:59.999Z'])
    assert.deepEqual(bounds('เดือนที่แล้ว'), ['2026-11-30T17:00:00.000Z', '2026-12-31T16:59:59.999Z'])
})

test('activity and monthly figures change day and month at Thai midnight', () => {
    const records = ['2026-11-30T16:59:59Z', '2026-11-30T17:00:00Z'].map((created_at, index) => ({
        id: String(index), created_at, action_type: 'approve_loan', staff_id: 'operator',
    }))
    const months = calculateMonthlyStats([], records)
    assert.deepEqual(months.map(month => [month.monthKey, month.reservations]).sort(), [['2026-11', 1], ['2026-12', 1]])
    const { dailyActivity } = processStaffActivityLog(records, [])
    assert.deepEqual(dailyActivity.map(day => day.count), [1, 1])
    assert.notEqual(dailyActivity[0].date, dailyActivity[1].date)
})

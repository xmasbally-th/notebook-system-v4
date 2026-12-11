import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'

const { parseStaffReturnCode, staffReturnCodePattern, selectStaffReturnMatches } =
    await createJiti(import.meta.url).import('../../lib/staff-return-lookup.ts')

test('accepts exact printed numbers and equipment QR links without truncation', () => {
    const uuid = '10000000-0000-4000-8000-000000000001'
    assert.deepEqual(parseStaffReturnCode(' #' + 'NB_002' + ' '), { value: 'NB_002', isId: false })
    assert.deepEqual(parseStaffReturnCode(' https://example.invalid/eq/' + uuid + '?mode=counter '), { value: uuid, isId: true })
    assert.deepEqual(parseStaffReturnCode('/equipment/' + uuid + 'A'), { value: uuid + 'A', isId: false })
    assert.equal(parseStaffReturnCode('/eq/%ZZ'), null)
    assert.equal(parseStaffReturnCode('  #  '), null)
})

test('looks up literal equipment numbers case-insensitively', () => {
    const input = 'a.*_%['
    const exact = new RegExp(staffReturnCodePattern(input, true), 'i')
    const partial = new RegExp(staffReturnCodePattern(input, false), 'i')
    assert(exact.test('A.*_%['))
    assert(!exact.test('prefix-A.*_%['))
    assert(!exact.test('axb_%['))
    assert(partial.test('prefix-A.*_%[-suffix'))
    assert(!partial.test('prefix-Axx_%[-suffix'))
})

test('never opens a return dialog automatically for a partial or ambiguous match', () => {
    const one = { id: 'one' }
    const two = { id: 'two' }
    assert.deepEqual(selectStaffReturnMatches([one], true), { kind: 'exact', loan: one })
    assert.deepEqual(selectStaffReturnMatches([one], false), { kind: 'choices', loans: [one] })
    assert.deepEqual(selectStaffReturnMatches([one, two], true), { kind: 'choices', loans: [one, two] })
})

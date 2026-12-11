import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'

const { default: LimitsTab, defaultLoanLimits } =
    await createJiti(import.meta.url, { jsx: true }).import('../../components/admin/settings/tabs/LimitsTab.tsx')

function numberInputs(node) {
    if (Array.isArray(node)) return node.flatMap(numberInputs)
    if (node?.type === 'input' && node.props.type === 'number') return [node]
    return node?.props ? numberInputs(node.props.children) : []
}

test('mobile and desktop preserve zero for the total loan limit', () => {
    let state = { ...defaultLoanLimits, student: { ...defaultLoanLimits.student, max_items: 0 } }
    let dirty = false
    const view = () => LimitsTab({
        loanLimits: state,
        setLoanLimits: update => { state = update(state) },
        activeEquipmentTypes: [],
        setIsDirty: value => { dirty = value },
    })
    // Each section renders a day limit and a total item limit for each user type.
    const [, mobileStudent, , , , , , desktopStudent] = numberInputs(view())
    assert.deepEqual([mobileStudent.props.value, desktopStudent.props.value], [0, 0])

    for (const input of [mobileStudent, desktopStudent]) {
        assert.equal(input.props.min, '0')
        input.props.onChange({ target: { value: '2' } })
        assert.equal(state.student.max_items, 2)
        input.props.onChange({ target: { value: '0' } })
        assert.equal(state.student.max_items, 0)
    }
    assert.equal(state.student.max_days, defaultLoanLimits.student.max_days)
    assert.equal(dirty, true)
})

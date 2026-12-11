import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const workspace = fileURLToPath(new URL('../../', import.meta.url))
const { BorrowerTypeStatus } = await createJiti(import.meta.url, {
    jsx: { runtime: 'automatic' }, fsCache: false, alias: { '@': workspace }
})
    .import('../../components/profile/BorrowerTypeRequest.tsx')

function render(profile) {
    return renderToStaticMarkup(createElement(BorrowerTypeStatus, { profile }))
}

test('a pending change displays the approved type separately from the requested type', () => {
    const html = render({ user_type: 'student', pending_user_type: 'lecturer' })
    assert.match(html, /ประเภทผู้ยืมที่ได้รับอนุมัติ<\/dt><dd[^>]*>นักศึกษา/)
    assert.match(html, /รออนุมัติประเภทอาจารย์/)
})

test('a migrated type is visible as legacy and pending while the approved type is empty', () => {
    const html = render({ legacy_user_type: 'staff', pending_user_type: 'staff', user_type: null })
    assert.match(html, /ประเภทผู้ยืมที่ได้รับอนุมัติ<\/dt><dd[^>]*>ยังไม่มีประเภทที่อนุมัติ/)
    assert.match(html, /ประเภทเดิมก่อนตรวจสอบ[^]*?บุคลากร/)
    assert.match(html, /รออนุมัติประเภทบุคลากร/)
})

test('a rejected change shows the decision reason while the old approval stays visible', () => {
    const html = render({
        user_type: 'student', rejected_user_type: 'staff', user_type_reject_reason: 'กรุณาตรวจสอบข้อมูลบุคลากร'
    })
    assert.match(html, /ประเภทผู้ยืมที่ได้รับอนุมัติ<\/dt><dd[^>]*>นักศึกษา/)
    assert.match(html, /คำขอประเภทบุคลากรถูกปฏิเสธ/)
    assert.match(html, /กรุณาตรวจสอบข้อมูลบุคลากร/)
})

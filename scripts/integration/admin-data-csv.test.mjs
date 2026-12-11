import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const workspace = fileURLToPath(new URL('../../', import.meta.url))
const jiti = createJiti(import.meta.url, { alias: { '@': workspace } })
const { parseImportFile } = await jiti.import('../../lib/data/dataImport.ts')
const exportModule = await jiti.import('../../lib/data/dataExport.ts')
const file = (text, name = 'equipment.csv') => new File([text], name)

test('normal CSV import preserves Thai, escaped quotes, commas, embedded line endings and quoted spaces', async () => {
    const text = '\uFEFF"equipment_number","name,display","notes"\r\n'
        + 'NB-01,"  โน้ตบุ๊ก, รุ่น ""ทดลอง""  ","บรรทัดแรก\r\nบรรทัดสอง\nบรรทัดสาม"\r\n'
        + 'NB-02,"กล้องถ่ายภาพ",\r\n'
    const result = await parseImportFile(file(text))
    assert.deepEqual(result, {
        data: [
            { equipment_number: 'NB-01', 'name,display': '  โน้ตบุ๊ก, รุ่น "ทดลอง"  ', notes: 'บรรทัดแรก\r\nบรรทัดสอง\nบรรทัดสาม' },
            { equipment_number: 'NB-02', 'name,display': 'กล้องถ่ายภาพ', notes: '' },
        ],
        errors: [],
    })
})

test('normal CSV import rejects unterminated quotes instead of inventing records', async () => {
    const result = await parseImportFile(file('equipment_number,name\r\nNB-01,กล้อง\r\nNB-02,"ชื่อ\r\nNB-03,อุปกรณ์'))
    assert.deepEqual(result.data, [])
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0], /แถวที่ 3/)
})

test('CSV import keeps valid rows and reports the starting line of a ragged record', async () => {
    const result = await parseImportFile(file('equipment_number,name\r\nNB-01,"ชื่อ\r\nสองบรรทัด"\r\n\r\nNB-02,ชื่อ,เกินมา\r\nNB-03,เครื่องฉาย'))
    assert.deepEqual(result.data, [
        { equipment_number: 'NB-01', name: 'ชื่อ\r\nสองบรรทัด' },
        { equipment_number: 'NB-03', name: 'เครื่องฉาย' },
    ])
    assert.deepEqual(result.errors, ['แถวที่ 5: จำนวนคอลัมน์ไม่ตรงกับหัวตาราง'])
})

test('data-management CSV export writes UTF-8 BOM and round-trips record strings and headers', async () => {
    const records = [
        { equipment_number: 'NB-01', 'name,display': ' โน้ตบุ๊ก, "รุ่น A" ', notes: 'หนึ่ง\rสอง\nสาม\r\nสี่' },
        { equipment_number: 'NB-02', 'name,display': 'กล้อง', notes: '' },
    ]
    const blob = exportModule.createCSVBlob(records)
    assert.deepEqual([...new Uint8Array(await blob.slice(0, 3).arrayBuffer())], [239, 187, 191])
    assert.deepEqual(await parseImportFile(file(blob)), { data: records, errors: [] })
})

test('JSON import keeps its existing object and array behavior', async () => {
    assert.deepEqual(await parseImportFile(file('{"name":"อุปกรณ์"}', 'equipment.json')), {
        data: [{ name: 'อุปกรณ์' }], errors: [],
    })
})

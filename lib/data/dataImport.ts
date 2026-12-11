/**
 * Data Import Functions
 */

import { DataType, RATE_LIMITS } from './dataHelpers'
import { parseCsvRows } from './csv'
import { safeImportDataServer, ImportResult } from '../../app/admin/data-management/actions'

export type { ImportResult }

export async function parseImportFile(file: File): Promise<{ data: any[]; errors: string[] }> {
    const text = await file.text()
    const errors: string[] = []

    if (file.name.endsWith('.json')) {
        try {
            const data = JSON.parse(text)
            if (!Array.isArray(data)) {
                return { data: [data], errors: [] }
            }
            return { data, errors: [] }
        } catch (e) {
            return { data: [], errors: ['ไม่สามารถอ่านไฟล์ JSON ได้'] }
        }
    }

    const csv = parseCsvRows(text)
    if (csv.invalidLine !== undefined) {
        return { data: [], errors: [`แถวที่ ${csv.invalidLine}: รูปแบบเครื่องหมายคำพูดใน CSV ไม่ถูกต้อง`] }
    }

    const [header, ...records] = csv.rows
    if (!header || records.length === 0) {
        return { data: [], errors: ['ไฟล์ CSV ต้องมีหัวตารางและข้อมูลอย่างน้อย 1 แถว'] }
    }

    const headers = header.values
    if (headers.some(name => !name.trim()) || new Set(headers).size !== headers.length) {
        return { data: [], errors: [`แถวที่ ${header.line}: หัวตาราง CSV ต้องมีชื่อคอลัมน์ครบและไม่ซ้ำกัน`] }
    }

    const data: Record<string, string>[] = []
    for (const { values, line } of records) {
        if (values.length !== headers.length) {
            errors.push(`แถวที่ ${line}: จำนวนคอลัมน์ไม่ตรงกับหัวตาราง`)
            continue
        }
        data.push(Object.fromEntries(headers.map((header, index) => [header, values[index]])))
    }

    return { data, errors }
}


export async function validateImportData(
    data: any[],
    dataType: DataType
): Promise<{ valid: any[]; errors: { row: number; message: string }[] }> {
    const valid: any[] = []
    const errors: { row: number; message: string }[] = []

    // Check rate limit
    if (data.length > RATE_LIMITS.import.maxRecords) {
        return {
            valid: [],
            errors: [{ row: 0, message: `จำนวนข้อมูลเกิน ${RATE_LIMITS.import.maxRecords} รายการ` }]
        }
    }

    const requiredFields: Record<DataType, string[]> = {
        loans: ['user_id', 'equipment_id', 'start_date', 'end_date'],
        reservations: ['user_id', 'equipment_id', 'start_date', 'end_date'],
        equipment: ['equipment_number', 'name'],
        notifications: ['user_id', 'type', 'title'],
        evaluations: ['loan_id', 'user_id', 'rating']
    }

    const required = requiredFields[dataType]

    data.forEach((record, index) => {
        const rowNum = index + 1
        const missingFields = required.filter(field => !record[field])

        if (missingFields.length > 0) {
            errors.push({
                row: rowNum,
                message: `ขาดฟิลด์: ${missingFields.join(', ')}`
            })
        } else {
            valid.push(record)
        }
    })

    return { valid, errors }
}

export async function importData(
    data: any[],
    dataType: DataType
): Promise<ImportResult> {
    return safeImportDataServer(data, dataType)
}

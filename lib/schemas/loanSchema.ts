import { z } from 'zod'
import { uuidSchema, isoDateStringSchema, timeStringSchema } from './commonSchema'

/**
 * Loan Schemas
 * ใช้สำหรับ Validate ข้อมูลคำขอยืมอุปกรณ์
 */

// Schema สำหรับสร้างคำขอยืมใหม่
export const submitLoanSchema = z.object({
    equipmentId: uuidSchema,
    startDate: isoDateStringSchema,
    endDate: isoDateStringSchema,
    returnTime: timeStringSchema.nullable().optional(),
})

const rejectionReason = z.string().trim().max(500, 'เหตุผลยาวเกินไป (สูงสุด 500 ตัวอักษร)')
export const bulkLoanActionSchema = z.object({
    loanIds: z.array(uuidSchema).min(1, 'กรุณาเลือกอย่างน้อย 1 รายการ'),
    reason: rejectionReason.optional(),
})

export const bulkRejectLoanSchema = bulkLoanActionSchema.extend({
    reason: rejectionReason.min(1, 'กรุณาระบุเหตุผลในการปฏิเสธ'),
})

// Schema สำหรับบันทึกการคืนอุปกรณ์
export const processReturnSchema = z.object({
    loanId: uuidSchema,
    equipmentId: uuidSchema,
    condition: z.enum(['good', 'damaged', 'missing_parts'], {
        message: 'กรุณาเลือกสภาพอุปกรณ์',
    }),
    notes: z.string().trim().max(1000, 'หมายเหตุยาวเกินไป').optional(),
})

// The staff desk can also record lost equipment and accepts free-form notes.
export const staffReturnSchema = processReturnSchema.extend({
    condition: z.enum([...processReturnSchema.shape.condition.options, 'lost']),
    notes: z.string().optional(),
})

export type StaffReturnInput = z.input<typeof staffReturnSchema>
export type AdminReturnCondition = z.input<typeof processReturnSchema>['condition']

// Helper: ดึงข้อมูลจาก FormData แล้ว Parse ผ่าน submitLoanSchema
export function parseLoanFormData(formData: FormData) {
    const raw = {
        equipmentId: formData.get('equipmentId') as string,
        startDate: formData.get('startDate') as string,
        endDate: formData.get('endDate') as string,
        returnTime: formData.get('returnTime') as string | null,
    }
    return submitLoanSchema.safeParse(raw)
}

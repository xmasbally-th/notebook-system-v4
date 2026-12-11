import { z } from 'zod'
import { uuidSchema } from './commonSchema'

export const createSpecialLoanSchema = z.object({
    requestId: uuidSchema,
    borrowerId: uuidSchema.nullish(),
    externalBorrowerName: z.string().trim().max(200).nullish(),
    externalBorrowerOrg: z.string().trim().max(200).nullish(),
    externalBorrowerPhone: z.string().trim().max(20).nullish(),
    equipmentTypeId: uuidSchema,
    equipmentIds: z.array(uuidSchema).max(9999),
    quantity: z.number().int().min(1, 'จำนวนต้องมากกว่า 0').max(9999, 'จำนวนสูงสุด 9,999 ชิ้น'),
    loanDate: z.iso.date({ message: 'วันที่ยืมไม่ถูกต้อง' }),
    returnDate: z.iso.date({ message: 'วันที่คืนไม่ถูกต้อง' }),
    purpose: z.string().trim().min(1, 'กรุณาระบุวัตถุประสงค์').max(1000, 'วัตถุประสงค์ยาวเกินไป'),
    notes: z.string().trim().max(2000, 'หมายเหตุยาวเกินไป').nullish(),
}).refine(
    ({ loanDate, returnDate }) => returnDate >= loanDate,
    { message: 'วันที่คืนต้องไม่ก่อนวันที่ยืม', path: ['returnDate'] }
).refine(
    ({ equipmentIds, quantity }) => equipmentIds.length === 0 ||
        (equipmentIds.length === quantity && new Set(equipmentIds.map(id => id.toLowerCase())).size === equipmentIds.length),
    { message: 'จำนวนอุปกรณ์ไม่ตรงกับรายการที่เลือก หรือมีอุปกรณ์ซ้ำ', path: ['equipmentIds'] }
).refine(
    ({ borrowerId, externalBorrowerName, externalBorrowerOrg, externalBorrowerPhone }) => borrowerId
        ? !externalBorrowerName && !externalBorrowerOrg && !externalBorrowerPhone
        : !!externalBorrowerName && !!externalBorrowerOrg,
    { message: 'กรุณาเลือกผู้ยืมภายใน หรือระบุชื่อและหน่วยงานผู้ยืมภายนอก', path: ['borrowerId'] }
)

export type CreateSpecialLoanInput = z.infer<typeof createSpecialLoanSchema>

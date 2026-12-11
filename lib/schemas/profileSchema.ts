import { z } from 'zod'
import { uuidSchema, thaiEnglishNameSchema, thaiPhoneSchema } from './commonSchema'
import { BORROWER_TYPES } from '@/lib/borrower-type'

/**
 * Profile Schemas
 * ใช้สำหรับ Validate ข้อมูลการลงทะเบียนและแก้ไขโปรไฟล์
 */

// Schema สำหรับการลงทะเบียนผู้ใช้ใหม่
export const completeRegistrationSchema = z.object({
    title: z.string().trim().min(1, 'กรุณาเลือกคำนำหน้า'),
    firstName: thaiEnglishNameSchema,
    lastName: thaiEnglishNameSchema,
    phone: thaiPhoneSchema,
    userType: z.enum(BORROWER_TYPES, { message: 'กรุณาเลือกประเภทผู้ยืม' }),
    departmentId: uuidSchema,
    userId: z.string().trim().min(1, 'กรุณากรอกรหัสนักศึกษา/บุคลากร'),
})

// Schema สำหรับ Admin แก้ไขโปรไฟล์ผู้ใช้
export const updateUserProfileSchema = z.object({
    userId: uuidSchema,
    firstName: thaiEnglishNameSchema.optional(),
    lastName: thaiEnglishNameSchema.optional(),
    title: z.string().trim().optional(),
    phoneNumber: thaiPhoneSchema.optional(),
    departmentId: uuidSchema.nullable().optional(),
    user_id: z.string().trim().optional(),
})

// Schema สำหรับเปลี่ยนสถานะผู้ใช้
export const accountStatusSchema = z.enum(['approved', 'rejected', 'pending'])
export type AccountStatus = z.infer<typeof accountStatusSchema>

const accountStatusSnapshotSchema = z.object({
    userId: uuidSchema,
    expectedStatus: accountStatusSchema,
    requestId: uuidSchema.nullable(),
    isTypeApproved: z.boolean(),
})
export type AccountStatusSnapshot = z.infer<typeof accountStatusSnapshotSchema>

export const updateUserStatusSchema = z.object({
    account: accountStatusSnapshotSchema,
    newStatus: accountStatusSchema,
    rejectReason: z.string().trim().optional().nullable(),
})

// Schema สำหรับเปลี่ยนบทบาทผู้ใช้
export const updateUserRoleSchema = z.object({
    userId: uuidSchema,
    newRole: z.enum(['admin', 'staff', 'user'], {
        message: 'บทบาทไม่ถูกต้อง',
    }),
})

// Schema สำหรับเปลี่ยนสถานะผู้ใช้หลายคน
export const bulkUpdateUserStatusSchema = z.object({
    accounts: z.array(accountStatusSnapshotSchema).min(1, 'กรุณาเลือกผู้ใช้อย่างน้อย 1 คน'),
    newStatus: accountStatusSchema,
})

export const reviewBorrowerTypeSchema = z.object({
    userId: uuidSchema,
    requestId: uuidSchema,
    decision: z.enum(['approve', 'reject']),
    rejectReason: z.string().trim().max(500).optional(),
})

// Helper: ดึงข้อมูลจาก FormData สำหรับ Registration
export function parseRegistrationFormData(formData: FormData) {
    const raw = {
        title: formData.get('title') as string,
        firstName: formData.get('first-name') as string,
        lastName: formData.get('last-name') as string,
        phone: formData.get('phone') as string,
        userType: formData.get('user-type') as string,
        departmentId: formData.get('department') as string,
        userId: formData.get('user-id') as string,
    }
    return completeRegistrationSchema.safeParse(raw)
}

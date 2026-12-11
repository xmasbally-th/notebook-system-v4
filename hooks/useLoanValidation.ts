'use client'

import { useQuery } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase/client'
import { useMemo } from 'react'

import { getPublicBookingLimits, usePublicBookingConfig } from './usePublicBookingConfig'

type UserType = 'student' | 'lecturer' | 'staff'

interface ValidationResult {
    isValid: boolean
    errors: string[]
    warnings: string[]
}

interface LoanValidationResult {
    validateDates: (startDate: string, endDate: string, returnTime?: string) => ValidationResult
    isLoading: boolean
    config: {
        maxDays: number
        maxItems: number
        typeLimits: Record<string, number>
        openingTime: string
        closingTime: string
        closedDates: string[]
        isLoanSystemActive: boolean
    } | null
    currentLoanCount: number
    activeLoans: any[]
}


export function useLoanValidation(userType: UserType, userId: string): LoanValidationResult {
    const { data: systemConfig, isLoading: configLoading } = usePublicBookingConfig()

    const { data: activeLoanData, isLoading: loansLoading } = useQuery({
        queryKey: ['my-active-loans-count', userId],
        staleTime: 60_000,
        queryFn: async () => {
            const { data, error } = await supabase
                .from('loanRequests')
                .select('id,equipment_id,equipment(equipment_type_id)')
                .eq('user_id', userId)
                .in('status', ['pending', 'approved'])
                .overrideTypes<{ id: string; equipment_id: string; equipment: { equipment_type_id: string | null } | null }[], { merge: false }>()

            if (error) return { count: 0, loans: [] }
            return { count: data?.length ?? 0, loans: data ?? [] }
        }
    })

    // Get limits based on user type
    const config = useMemo(() => {
        if (!systemConfig) return null

        return {
            ...getPublicBookingLimits(systemConfig, userType),
            openingTime: systemConfig.opening_time || '08:30',
            closingTime: systemConfig.closing_time || '16:30',
            closedDates: (systemConfig.closed_dates as string[]) || [],
            isLoanSystemActive: systemConfig.is_loan_system_active ?? true
        }
    }, [systemConfig, userType])

    const currentLoanCount = activeLoanData?.count || 0
    const activeLoans = activeLoanData?.loans || []

    // Validation function
    const validateDates = (startDate: string, endDate: string, returnTime?: string, equipmentTypeId?: string): ValidationResult => {
        const errors: string[] = []
        const warnings: string[] = []

        if (!config) {
            return { isValid: false, errors: [configLoading ? 'กำลังโหลดการตั้งค่าระบบ...' : 'ไม่สามารถโหลดการตั้งค่าระบบได้ กรุณาลองใหม่'], warnings: [] }
        }

        // Check if loan system is active
        if (!config.isLoanSystemActive) {
            errors.push('ระบบยืม-คืนปิดให้บริการชั่วคราว')
            return { isValid: false, errors, warnings }
        }

        // Check if dates are provided
        if (!startDate || !endDate) {
            errors.push('กรุณาระบุวันที่ยืมและวันที่คืน')
            return { isValid: false, errors, warnings }
        }

        const start = new Date(startDate)
        const end = new Date(endDate)
        const today = new Date()
        today.setHours(0, 0, 0, 0)

        // Check if start date is in the past
        if (start < today) {
            errors.push('วันที่ยืมต้องไม่เป็นวันที่ผ่านมาแล้ว')
        }

        // Check if end date is before start date
        if (end < start) {
            errors.push('วันที่คืนต้องไม่ก่อนวันที่ยืม')
        }

        // Calculate loan duration
        const durationMs = end.getTime() - start.getTime()
        const durationDays = Math.ceil(durationMs / (1000 * 60 * 60 * 24)) + 1 // +1 because same day = 1 day

        // Check max days
        if (durationDays > config.maxDays) {
            errors.push(`ระยะเวลายืมเกินกำหนดสูงสุด (สูงสุด ${config.maxDays} วัน คุณเลือก ${durationDays} วัน)`)
        }

        // Check max items
        if (currentLoanCount >= config.maxItems) {
            errors.push(`คุณมีรายการยืมถึงขีดจำกัดแล้ว (สูงสุด ${config.maxItems} รายการ)`)
        }

        // Check type limits
        if (equipmentTypeId && config.typeLimits[equipmentTypeId]) {
            const typeLimit = config.typeLimits[equipmentTypeId]
            // Count active loans for this type
            const activeTypeLoans = activeLoans.filter((loan: any) =>
                loan.equipment?.equipment_type_id === equipmentTypeId
            ).length

            if (activeTypeLoans >= typeLimit) {
                errors.push(`คุณยืมอุปกรณ์ประเภทนี้ครบจำนวนที่กำหนดแล้ว (สูงสุด ${typeLimit} รายการ)`)
            }
        }

        // Check if start date is on closed date
        const startDateStr = start.toISOString().split('T')[0]
        if (config.closedDates.includes(startDateStr)) {
            errors.push('วันที่ยืมตรงกับวันหยุดทำการ')
        }

        // Check if end date is on closed date
        const endDateStr = end.toISOString().split('T')[0]
        if (config.closedDates.includes(endDateStr)) {
            errors.push('วันที่คืนตรงกับวันหยุดทำการ')
        }

        // Check return time if provided
        if (returnTime) {
            const [hours, minutes] = returnTime.split(':').map(Number)
            const [openHours, openMinutes] = config.openingTime.split(':').map(Number)
            const [closeHours, closeMinutes] = config.closingTime.split(':').map(Number)

            const returnMinutes = hours * 60 + minutes
            const openingMinutes = openHours * 60 + openMinutes
            const closingMinutes = closeHours * 60 + closeMinutes

            if (returnMinutes < openingMinutes || returnMinutes > closingMinutes) {
                errors.push(`เวลาคืนต้องอยู่ในช่วงเวลาทำการ (${config.openingTime} - ${config.closingTime})`)
            }
        }

        // Warnings
        if (durationDays >= config.maxDays - 1) {
            warnings.push('ระยะเวลายืมใกล้ถึงขีดจำกัดสูงสุด')
        }

        if (currentLoanCount >= config.maxItems - 1 && currentLoanCount < config.maxItems) {
            warnings.push('คุณมีรายการยืมใกล้ถึงขีดจำกัด')
        }

        return {
            isValid: errors.length === 0,
            errors,
            warnings
        }
    }

    return {
        validateDates,
        isLoading: configLoading || loansLoading,
        config,
        currentLoanCount,
        activeLoans
    }
}

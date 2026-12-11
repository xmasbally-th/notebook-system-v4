import { createClient } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { ArrowLeft, CheckCircle, AlertTriangle, Clock, Wrench } from 'lucide-react'
import LoanRequestForm from './loan-form'
import ReservationForm from './reservation-form'
import BorrowTabs from './borrow-tabs'
import { verifyCounterToken } from '@/lib/counter-session'
import { withAuthReturn } from '@/lib/auth-return'

import type { Database } from '@/supabase/types'

type ViewerProfile = Pick<Database['public']['Tables']['profiles']['Row'], 'status' | 'role' | 'user_type'>
type EquipmentDetails = Pick<Database['public']['Tables']['equipment']['Row'], 'id' | 'name' | 'equipment_number' | 'status' | 'images'> & {
    equipment_types: { name: string; icon: string } | null
}

const STATUS_CONFIG = {
    ready: { label: 'พร้อมให้ยืม', color: 'bg-green-100 text-green-700', icon: CheckCircle },
    active: { label: 'พร้อมให้ยืม', color: 'bg-green-100 text-green-700', icon: CheckCircle }, // Legacy enum value
    borrowed: { label: 'กำลังถูกยืม', color: 'bg-blue-100 text-blue-700', icon: Clock },
    maintenance: { label: 'ซ่อมบำรุง', color: 'bg-yellow-100 text-yellow-700', icon: Wrench },
    retired: { label: 'ปลดระวาง', color: 'bg-gray-100 text-gray-500', icon: AlertTriangle },
}

export default async function EquipmentDetailsPage({
    params,
    searchParams
}: {
    params: Promise<{ id: string }>,
    searchParams?: Promise<{ mode?: string; token?: string }>
}) {
    const [{ id }, resolvedSearchParams] = await Promise.all([params, searchParams])
    const rawToken = resolvedSearchParams?.token

    let isCounterMode = false
    let verifiedToken: string | undefined = undefined

    if (rawToken) {
        const check = verifyCounterToken(rawToken)
        if (check.valid && (!check.equipmentId || check.equipmentId === id)) {
            isCounterMode = true
            verifiedToken = rawToken
        }
    }

    const supabase = await createClient()

    const viewerRequest = (async () => {
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) return null

        const { data: profile, error } = await supabase
            .from('profiles')
            .select('status, role, user_type')
            .eq('id', user.id)
            .maybeSingle()
            .overrideTypes<ViewerProfile, { merge: false }>()

        if (error) throw new Error('Unable to load borrower profile')
        return profile ? { id: user.id, ...profile } : null
    })()

    const [{ data: item, error: equipmentError }, viewer] = await Promise.all([
        supabase.from('equipment')
            .select('id, name, equipment_number, status, images, equipment_types(name, icon)')
            .eq('id', id)
            .maybeSingle()
            .overrideTypes<EquipmentDetails, { merge: false }>(),
        viewerRequest,
    ])
    if (equipmentError) throw new Error('Unable to load equipment details')
    if (!item) notFound()

    const userStatus = viewer?.status ?? 'guest'
    const userRole = viewer?.role ?? 'user'
    const isStaffOrAdmin = userRole === 'staff' || userRole === 'admin'
    if (!isCounterMode && isStaffOrAdmin && resolvedSearchParams?.mode === 'counter') {
        isCounterMode = true
    }

    const redirectTarget = `/equipment/${id}${rawToken ? `?mode=counter&token=${encodeURIComponent(rawToken)}` : ''}`
    const typeReturnTarget = isCounterMode && verifiedToken ? `/eq/${id}` : `/equipment/${id}`

    const images = Array.isArray(item.images) ? item.images : []
    const imageUrl = images.length > 0 ? (images[0] as string) : 'https://placehold.co/800x600?text=No+Image'
    const equipmentType = item.equipment_types || { name: 'ทั่วไป', icon: '📦' }
    const equipmentStatus = (item.status || 'ready') as keyof typeof STATUS_CONFIG
    const statusConfig = STATUS_CONFIG[equipmentStatus] || STATUS_CONFIG.ready
    const StatusIcon = statusConfig.icon

    // Check if equipment is available for borrowing
    // Support both old enum ('active') and new enum ('ready')
    const canBorrow = equipmentStatus === 'ready' || equipmentStatus === 'active'

    return (
        <div className="min-h-screen bg-gray-50 py-8 px-4 sm:px-6 lg:px-8">
            <div className="max-w-4xl mx-auto">
                <Link href="/equipment" className="inline-flex items-center text-sm text-gray-500 hover:text-gray-900 mb-6">
                    <ArrowLeft className="w-4 h-4 mr-2" />
                    กลับไปรายการอุปกรณ์
                </Link>

                <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden">
                    <div className="grid grid-cols-1 md:grid-cols-2">
                        {/* Image Side - Thumbnail */}
                        <div className="bg-gray-100 relative flex items-center justify-center p-4">
                            <img
                                src={imageUrl}
                                alt={item.name}
                                className="object-contain w-full max-h-[200px] md:max-h-[250px] rounded-lg"
                            />
                        </div>

                        {/* Content Side */}
                        <div className="p-5 md:p-8 space-y-6">
                            <div>
                                <div className="flex items-center justify-between gap-2 mb-2">
                                    <div className="flex items-center gap-2 text-sm text-blue-600 font-medium">
                                        <span>{equipmentType.icon}</span>
                                        <span>{equipmentType.name}</span>
                                    </div>
                                    <span className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-full ${statusConfig.color}`}>
                                        <StatusIcon className="w-3 h-3" />
                                        {statusConfig.label}
                                    </span>
                                </div>
                                <h1 className="text-2xl md:text-3xl font-bold text-gray-900 mb-2">{item.name}</h1>
                                <p className="text-gray-500 font-mono text-sm">หมายเลขครุภัณฑ์: {item.equipment_number}</p>
                            </div>

                            {/* Staff Quick Action Banner (When scanned by staff/admin) */}
                            {isStaffOrAdmin && (
                                <div className="p-3.5 bg-indigo-50/80 border border-indigo-200 rounded-xl flex items-center justify-between gap-3 shadow-2xs">
                                    <div className="flex items-center gap-2.5">
                                        <span className="text-base">⚡</span>
                                        <div>
                                            <p className="text-xs font-bold text-indigo-950">
                                                เข้าสู่ระบบในฐานะเจ้าหน้าที่ ({userRole})
                                            </p>
                                            <p className="text-[11px] text-indigo-700">
                                                ต้องการบันทึกการยืมด่วนให้ผู้ใช้อื่น หรือรับคืนที่เคาน์เตอร์?
                                            </p>
                                        </div>
                                    </div>
                                    <Link
                                        href="/staff/counter"
                                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold whitespace-nowrap shadow-xs transition-all"
                                    >
                                        เคาน์เตอร์ด่วน
                                    </Link>
                                </div>
                            )}

                            <div className="border-t border-gray-100 pt-6">
                                {viewer?.status === 'approved' && !viewer.user_type ? (
                                    <div className="bg-amber-50 border border-amber-200 text-amber-900 p-4 rounded-xl text-sm space-y-3">
                                        <p>ประเภทผู้ยืมยังไม่ได้รับอนุมัติ หรือกำลังรอผู้ดูแลระบบอนุมัติ</p>
                                        <Link href={withAuthReturn('/profile', typeReturnTarget)} className="inline-block font-semibold underline">
                                            ตรวจสอบประเภทผู้ยืมในโปรไฟล์
                                        </Link>
                                    </div>
                                ) : viewer?.status === 'approved' ? (
                                    canBorrow ? (
                                        <BorrowTabs
                                            key={`${item.id}:${isCounterMode ? 'counter' : 'reservation'}`}
                                            equipmentId={item.id}
                                            isCounterMode={isCounterMode}
                                            loanForm={<LoanRequestForm equipmentId={item.id} userId={viewer.id} userType={viewer.user_type!} isCounterMode={isCounterMode} counterToken={verifiedToken} />}
                                            reservationForm={<ReservationForm equipmentId={item.id} userId={viewer.id} userType={viewer.user_type!} userRole={userRole} />}
                                        />
                                    ) : (
                                        <div className="bg-yellow-50 text-yellow-800 p-4 rounded-lg text-sm">
                                            อุปกรณ์นี้ไม่พร้อมให้ยืมในขณะนี้ ({statusConfig.label})
                                        </div>
                                    )
                                ) : (
                                    <div className="bg-amber-50 border border-amber-200 text-amber-900 p-4 rounded-xl text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                        <div>
                                            <p className="font-semibold">
                                                {userStatus === 'pending'
                                                    ? 'บัญชีของคุณอยู่ระหว่างการรออนุมัติ'
                                                    : 'กรุณาเข้าสู่ระบบเพื่อทำรายการยืมอุปกรณ์'}
                                            </p>
                                            <p className="text-xs text-amber-700 mt-0.5">
                                                {userStatus === 'pending'
                                                    ? 'ไม่สามารถยืมหรือจองอุปกรณ์ได้ในขณะนี้'
                                                    : 'เข้าสู่ระบบด้วยบัญชี Google ของมหาวิทยาลัยเพื่อดำเนินการต่อ'}
                                            </p>
                                        </div>
                                        {userStatus !== 'pending' && (
                                            <Link
                                                href={`/login?redirect=${encodeURIComponent(redirectTarget)}`}
                                                className="inline-flex items-center justify-center px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold whitespace-nowrap shadow-xs transition-all shrink-0"
                                            >
                                                เข้าสู่ระบบ
                                            </Link>
                                        )}
                                    </div>
                                )}

                                {/* Cancel Button */}
                                <div className="mt-4">
                                    <Link
                                        href="/equipment"
                                        className="inline-flex items-center justify-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm font-medium"
                                    >
                                        <ArrowLeft className="w-4 h-4" />
                                        ยกเลิก
                                    </Link>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    )
}


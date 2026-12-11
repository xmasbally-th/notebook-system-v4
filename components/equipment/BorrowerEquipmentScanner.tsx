'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import { extractEquipmentIdentifier } from '@/lib/qr-scan-resolver'
import { supabase } from '@/lib/supabase/client'
import QrScannerModal from '@/components/scanner/QrScannerModal'
import type { Database } from '@/supabase/types'

const maxMatches = 8
type EquipmentMatch = Pick<Database['public']['Tables']['equipment']['Row'], 'id' | 'name' | 'equipment_number'>

function ManualEquipmentLookup({ code, onChoose }: { code: string; onChoose: (id: string) => void }) {
    const suffix = code.trim()
    const validSuffix = /^[A-Za-z0-9./-]{3,32}$/.test(suffix)
    const [submittedSuffix, setSubmittedSuffix] = useState('')
    const showResults = validSuffix && submittedSuffix === suffix
    const { data, isError, isFetching, refetch } = useQuery({
        enabled: showResults,
        queryKey: ['equipment-number-suffix', submittedSuffix],
        staleTime: 0,
        retry: false,
        queryFn: async ({ signal }) => {
            const { data, error } = await supabase.from('equipment')
                .select('id, name, equipment_number')
                .eq('is_active', true)
                .ilike('equipment_number', `%${submittedSuffix}`)
                .order('equipment_number')
                .limit(maxMatches + 1)
                .abortSignal(signal)
                .overrideTypes<EquipmentMatch[], { merge: false }>()
            if (error) throw error
            return data
        },
    })

    return (
        <div className="space-y-2 border-t border-gray-200 pt-3">
            <p className="text-xs text-gray-600">จำรหัสเต็มไม่ได้ พิมพ์ท้ายรหัสอย่างน้อย 3 ตัว แล้วเลือกรายการ</p>
            <button
                type="button"
                disabled={!validSuffix || isFetching}
                onClick={() => {
                    if (showResults) void refetch()
                    else setSubmittedSuffix(suffix)
                }}
                className="w-full rounded-xl border border-indigo-200 px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
            >
                {isFetching ? 'กำลังค้นหา…' : 'ค้นหาจากท้ายรหัส'}
            </button>
            {showResults && (
                <div aria-live="polite">
                    {isError && <p className="text-xs text-red-600">ค้นหาอุปกรณ์ไม่สำเร็จ กรุณาลองใหม่</p>}
                    {!isFetching && !isError && data?.length === 0 && (
                        <p className="text-xs text-gray-600">ไม่พบอุปกรณ์ที่ตรงกับท้ายรหัสนี้</p>
                    )}
                    {!!data?.length && (
                        <ul className="max-h-40 space-y-1 overflow-y-auto">
                            {data.slice(0, maxMatches).map(item => (
                                <li key={item.id}>
                                    <button
                                        type="button"
                                        onClick={() => onChoose(item.id)}
                                        className="w-full rounded-lg border border-gray-200 px-3 py-2 text-left text-sm hover:bg-indigo-50"
                                    >
                                        <span className="block font-semibold text-gray-900">{item.equipment_number}</span>
                                        <span className="block text-xs text-gray-600">{item.name}</span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                    {data && data.length > maxMatches && (
                        <p className="pt-1 text-xs text-gray-600">พิมพ์ท้ายรหัสเพิ่มเพื่อจำกัดผลการค้นหา</p>
                    )}
                </div>
            )}
        </div>
    )
}

export default function BorrowerEquipmentScanner({ onClose }: { onClose: () => void }) {
    const router = useRouter()

    return (
        <QrScannerModal
            isOpen
            onClose={onClose}
            onScanSuccess={(decodedText) => {
                let target = ''
                try {
                    target = extractEquipmentIdentifier(decodedText)
                } catch {
                    // An unreadable URL should leave the launcher usable.
                }
                onClose()
                if (target) router.push(`/eq/${encodeURIComponent(target)}`)
            }}
            title="สแกน QR Code บนตัวเครื่อง"
            subtitle="ส่องกล้องไปที่สติกเกอร์ QR Code บนเครื่องเพื่อปลดล็อกการยืมทันที"
            renderManualLookup={(code) => (
                <ManualEquipmentLookup code={code} onChoose={(id) => {
                    onClose()
                    router.push(`/equipment/${encodeURIComponent(id)}`)
                }} />
            )}
        />
    )
}

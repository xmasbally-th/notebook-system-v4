'use client'

import React, { useState } from 'react'
import dynamic from 'next/dynamic'
import { Camera } from 'lucide-react'

const BorrowerEquipmentScanner = dynamic(
    () => import('@/components/equipment/BorrowerEquipmentScanner'),
    { ssr: false }
)

export default function EquipmentScanBanner() {
    const [isScannerOpen, setIsScannerOpen] = useState(false)


    return (
        <>
            <div className="bg-gradient-to-r from-blue-700/90 via-indigo-700/90 to-blue-800 text-white p-4 sm:p-5 rounded-2xl shadow-sm border border-blue-400/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 backdrop-blur-sm">
                <div className="flex items-start gap-3.5">
                    <div className="p-2.5 bg-white/15 text-white rounded-xl shrink-0 shadow-xs backdrop-blur-xs">
                        <Camera className="w-5 h-5 sm:w-6 sm:h-6" />
                    </div>
                    <div>
                        <h3 className="font-bold text-sm sm:text-base text-white">ขอยืมวันนี้ที่เคาน์เตอร์</h3>
                        <p className="text-xs text-blue-100 mt-1 max-w-xl leading-relaxed">
                            สแกน QR บนเครื่องเพื่อเปิดฟอร์มขอยืม แล้วรอเจ้าหน้าที่ส่งมอบหลังส่งคำขอ
                        </p>
                    </div>
                </div>

                <button
                    type="button"
                    onClick={() => setIsScannerOpen(true)}
                    className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-white hover:bg-blue-50 text-blue-900 rounded-xl text-xs sm:text-sm font-bold shadow-md hover:shadow-lg active:scale-95 transition-all shrink-0 cursor-pointer"
                >
                    <Camera className="w-4 h-4 text-blue-600" />
                    <span>สแกน QR เพื่อขอยืมวันนี้</span>
                </button>
            </div>

            {isScannerOpen && (
                <BorrowerEquipmentScanner onClose={() => setIsScannerOpen(false)} />
            )}
        </>
    )
}

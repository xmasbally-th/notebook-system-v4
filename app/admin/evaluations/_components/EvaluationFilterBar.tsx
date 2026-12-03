'use client'

import { Search } from 'lucide-react'
import type { RatingFilter } from '../types'

interface EvaluationFilterBarProps {
    searchTerm: string
    setSearchTerm: (term: string) => void
    ratingFilter: RatingFilter
    setRatingFilter: (filter: RatingFilter) => void
    pageSize: number
    setPageSize: (size: number) => void
}

export default function EvaluationFilterBar({
    searchTerm,
    setSearchTerm,
    ratingFilter,
    setRatingFilter,
    pageSize,
    setPageSize
}: EvaluationFilterBarProps) {
    return (
        <div className="p-4 border-b border-gray-200 flex flex-col md:flex-row gap-3 justify-between items-stretch md:items-center bg-gray-50/50">
            <div className="relative flex-1 max-w-md">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <input
                    type="text"
                    aria-label="ค้นหาผู้ใช้ อีเมล หรือชื่ออุปกรณ์"
                    placeholder="ค้นหาผู้ใช้, อีเมล, ชื่ออุปกรณ์, รหัสครุภัณฑ์..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm bg-white"
                />
            </div>

            <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-gray-500 whitespace-nowrap">ตัวกรองคะแนน:</span>
                    <select
                        value={ratingFilter}
                        aria-label="ตัวกรองคะแนนประเมิน"
                        onChange={(e) => setRatingFilter(e.target.value as RatingFilter)}
                        className="px-3 py-1.5 border border-gray-300 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium bg-white"
                    >
                        <option value="all">คะแนนทั้งหมด</option>
                        <option value="high">ดีเยี่ยม (4-5 ดาว)</option>
                        <option value="medium">ปานกลาง (3 ดาว)</option>
                        <option value="low">ปรับปรุง (1-2 ดาว)</option>
                    </select>
                </div>

                {/* Page Size Selector */}
                <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-gray-500 whitespace-nowrap">แสดงหน้าละ:</span>
                    <select
                        value={pageSize}
                        aria-label="แสดงหน้าละ"
                        onChange={(e) => setPageSize(Number(e.target.value))}
                        className="px-2 py-1.5 border border-gray-300 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium bg-white"
                    >
                        <option value={10}>10 รายการ</option>
                        <option value={25}>25 รายการ</option>
                        <option value={50}>50 รายการ</option>
                    </select>
                </div>
            </div>
        </div>
    )
}

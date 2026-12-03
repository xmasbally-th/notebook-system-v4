'use client'

import { Star, MessageSquare, CheckCircle2, ThumbsUp } from 'lucide-react'
import type { EvaluationStats } from '../types'

interface EvaluationStatsCardsProps {
    stats: EvaluationStats
}

function getSatisfactionLabel(avg: number): string {
    if (avg >= 4.51) return 'ระดับมากที่สุด'
    if (avg >= 3.51) return 'ระดับมาก'
    if (avg >= 2.51) return 'ระดับปานกลาง'
    if (avg >= 1.51) return 'ระดับน้อย'
    if (avg > 0) return 'ระดับน้อยที่สุด'
    return 'ยังไม่มีข้อมูลในช่วงเวลานี้'
}

export default function EvaluationStatsCards({ stats }: EvaluationStatsCardsProps) {
    const highRatingRate = stats.total > 0 ? (stats.highRatingCount / stats.total) * 100 : 0

    return (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {/* 1. คะแนนเฉลี่ยรวม */}
            <div className="bg-gradient-to-br from-amber-500 to-amber-600 p-5 rounded-2xl shadow-md border border-amber-400 text-white transform hover:scale-[1.02] transition-all duration-200 flex flex-col justify-between h-[116px]">
                <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-amber-50/90">คะแนนเฉลี่ยรวม</p>
                    <Star className="w-5 h-5 fill-white text-white opacity-80" />
                </div>
                <div>
                    <h3 className="text-3xl font-extrabold leading-none">
                        {stats.avg > 0 ? stats.avg.toFixed(2) : '0.00'}
                        <span className="text-lg font-medium text-amber-100"> / 5</span>
                    </h3>
                    <p className="text-xs text-amber-100/85 mt-1">{getSatisfactionLabel(stats.avg)}</p>
                </div>
            </div>

            {/* 2. จำนวนการประเมินทั้งหมด */}
            <div className="bg-gradient-to-br from-blue-500 to-blue-600 p-5 rounded-2xl shadow-md border border-blue-400 text-white transform hover:scale-[1.02] transition-all duration-200 flex flex-col justify-between h-[116px]">
                <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-blue-50/90">จำนวนการประเมิน</p>
                    <CheckCircle2 className="w-5 h-5 text-white opacity-80" />
                </div>
                <div>
                    <h3 className="text-3xl font-extrabold leading-none">{stats.total.toLocaleString()}</h3>
                    <p className="text-xs text-blue-100/80 mt-1">รายการในช่วงเวลาที่เลือก</p>
                </div>
            </div>

            {/* 3. ความพึงพอใจระดับดีเยี่ยม (4-5 ดาว) */}
            <div className="bg-gradient-to-br from-emerald-500 to-emerald-600 p-5 rounded-2xl shadow-md border border-emerald-400 text-white transform hover:scale-[1.02] transition-all duration-200 flex flex-col justify-between h-[116px]">
                <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-emerald-50/90">พึงพอใจ 4-5 ดาว</p>
                    <ThumbsUp className="w-5 h-5 text-white opacity-80" />
                </div>
                <div>
                    <h3 className="text-3xl font-extrabold leading-none">
                        {stats.total > 0 ? `${highRatingRate.toFixed(1)}%` : '0%'}
                    </h3>
                    <p className="text-xs text-emerald-100/80 mt-1">
                        {stats.highRatingCount.toLocaleString()} จาก {stats.total.toLocaleString()} รายการ
                    </p>
                </div>
            </div>

            {/* 4. ข้อเสนอแนะเพิ่มเติม */}
            <div className="bg-gradient-to-br from-indigo-500 to-indigo-600 p-5 rounded-2xl shadow-md border border-indigo-400 text-white transform hover:scale-[1.02] transition-all duration-200 flex flex-col justify-between h-[116px]">
                <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-indigo-50/90">ข้อเสนอแนะเพิ่มเติม</p>
                    <MessageSquare className="w-5 h-5 text-white opacity-80" />
                </div>
                <div>
                    <h3 className="text-3xl font-extrabold leading-none">{stats.comments.toLocaleString()}</h3>
                    <p className="text-xs text-indigo-100/80 mt-1">ความคิดเห็นจากผู้ใช้งาน</p>
                </div>
            </div>
        </div>
    )
}

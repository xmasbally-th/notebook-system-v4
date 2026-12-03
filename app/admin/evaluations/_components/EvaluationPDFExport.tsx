'use client'

import { useState } from 'react'
import { FileDown, Loader2 } from 'lucide-react'
import { parseISO, isValid } from 'date-fns'
import { formatThaiDate, formatThaiDateLong, formatThaiDateTime } from '@/lib/formatThaiDate'
import type { DateRange, EvaluationItem } from '../types'

interface EvaluationPDFExportProps {
    evaluations: EvaluationItem[]
    dateRange: DateRange
    isLoading?: boolean
    buttonText?: string
    buttonClassName?: string
}

const REPORT_TITLE = 'รายงานสรุปผลการประเมินความพึงพอใจการใช้งานระบบยืม-คืนพัสดุและครุภัณฑ์ออนไลน์'
const ORGANIZATION = 'คณะวิทยาการจัดการ มหาวิทยาลัยราชภัฏลำปาง'

const THAI_MONTHS = [
    'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน',
    'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม',
    'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'
]

function escapeHtml(val: unknown): string {
    if (val === null || val === undefined) return ''
    return String(val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
}

function getSatisfactionLevel(avg: number): string {
    if (avg >= 4.51) return 'มากที่สุด'
    if (avg >= 3.51) return 'มาก'
    if (avg >= 2.51) return 'ปานกลาง'
    if (avg >= 1.51) return 'น้อย'
    if (avg > 0) return 'น้อยที่สุด'
    return '-'
}

function getLevelBadgeClass(avg: number): string {
    if (avg >= 4.51) return 'badge-emerald'
    if (avg >= 3.51) return 'badge-green'
    if (avg >= 2.51) return 'badge-amber'
    if (avg > 0) return 'badge-red'
    return 'badge-gray'
}

function computeStats(scores: number[]): { count: number; mean: number; sd: number; percent: number } {
    const validScores = scores.filter((s) => typeof s === 'number' && !Number.isNaN(s) && s > 0)
    const count = validScores.length
    if (count === 0) return { count: 0, mean: 0, sd: 0, percent: 0 }

    const mean = validScores.reduce((acc, v) => acc + v, 0) / count
    const variance = count > 1
        ? validScores.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (count - 1)
        : 0
    const sd = Math.sqrt(variance)
    const percent = (mean / 5) * 100

    return { count, mean, sd, percent }
}

function extractItemScores(item: EvaluationItem) {
    const d = item.details || {}

    const legacyAvg = (obj: unknown): number | null => {
        if (!obj || typeof obj !== 'object') return null
        const vals = Object.values(obj as Record<string, unknown>).filter(
            (v): v is number => typeof v === 'number' && v > 0
        )
        if (!vals.length) return null
        return vals.reduce((a, b) => a + b, 0) / vals.length
    }

    const system = typeof d.system_overall === 'number' && d.system_overall > 0
        ? d.system_overall
        : legacyAvg(d.system)

    const speed = typeof d.service_speed === 'number' && d.service_speed > 0
        ? d.service_speed
        : null

    const staff = typeof d.service_staff === 'number' && d.service_staff > 0
        ? d.service_staff
        : null

    const legacyService = speed === null && staff === null ? legacyAvg(d.service) : null

    const equipment = typeof d.equipment_quality === 'number' && d.equipment_quality > 0
        ? d.equipment_quality
        : legacyAvg(d.equipment)

    const overall = typeof d.overall_satisfaction === 'number' && d.overall_satisfaction > 0
        ? d.overall_satisfaction
        : (item.rating > 0 ? item.rating : null)

    return { system, speed, staff, legacyService, equipment, overall }
}

function formatDateRangeLabel(dateStr: string): string {
    const parsed = parseISO(dateStr)
    if (!isValid(parsed)) return escapeHtml(dateStr)
    return formatThaiDateLong(parsed)
}

export default function EvaluationPDFExport({
    evaluations,
    dateRange,
    isLoading = false,
    buttonText = 'ส่งออก PDF',
    buttonClassName
}: EvaluationPDFExportProps) {
    const [isGenerating, setIsGenerating] = useState(false)

    const handleExportPDF = () => {
        if (!evaluations.length) return
        setIsGenerating(true)

        const printContent = generateEvaluationPrintableHTML(evaluations, dateRange)
        const printWindow = window.open('', '_blank')

        if (!printWindow) {
            setIsGenerating(false)
            alert('กรุณาอนุญาตให้เปิด popup เพื่อส่งออก PDF (เลือก "Save as PDF" ในหน้าต่างพิมพ์)')
            return
        }

        let triggered = false
        const triggerPrint = () => {
            if (triggered) return
            triggered = true
            try {
                printWindow.focus()
                printWindow.print()
            } finally {
                setIsGenerating(false)
            }
        }

        printWindow.document.open()
        printWindow.document.write(printContent)
        printWindow.document.close()

        const waitAndPrint = () => {
            const fontsReady = printWindow.document.fonts?.ready
            if (fontsReady) {
                fontsReady.then(() => setTimeout(triggerPrint, 300)).catch(() => setTimeout(triggerPrint, 500))
            } else {
                setTimeout(triggerPrint, 500)
            }
        }

        if (printWindow.document.readyState === 'complete') {
            waitAndPrint()
        } else {
            printWindow.onload = waitAndPrint
        }

        // Fallback safety timeout so button never stays stuck
        setTimeout(() => {
            if (!triggered) triggerPrint()
        }, 4000)
    }

    const defaultButtonClass =
        'flex items-center justify-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium shadow-sm hover:shadow'

    return (
        <button
            type="button"
            onClick={handleExportPDF}
            disabled={isGenerating || isLoading || evaluations.length === 0}
            className={buttonClassName || defaultButtonClass}
        >
            {isGenerating ? (
                <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
                <FileDown className="w-4 h-4" />
            )}
            <span>{buttonText}</span>
        </button>
    )
}

function generateEvaluationPrintableHTML(
    evaluations: EvaluationItem[],
    dateRange: DateRange
): string {
    const total = evaluations.length
    const overallRatings = evaluations.map((e) => e.rating || 0).filter((r) => r > 0)
    const overallSummary = computeStats(overallRatings)

    const highRatingCount = evaluations.filter((e) => e.rating >= 4).length
    const highRatingRate = total > 0 ? (highRatingCount / total) * 100 : 0

    const suggestionsList = evaluations.filter((e) => e.suggestions && e.suggestions.trim().length > 0)

    // 5-criteria scores collection
    const criteriaScores = {
        system_overall: [] as number[],
        service_speed: [] as number[],
        service_staff: [] as number[],
        equipment_quality: [] as number[],
        overall_satisfaction: [] as number[],
    }

    evaluations.forEach((item) => {
        const s = extractItemScores(item)
        if (s.system !== null) criteriaScores.system_overall.push(s.system)
        if (s.speed !== null) criteriaScores.service_speed.push(s.speed)
        else if (s.legacyService !== null) criteriaScores.service_speed.push(s.legacyService)
        if (s.staff !== null) criteriaScores.service_staff.push(s.staff)
        else if (s.legacyService !== null) criteriaScores.service_staff.push(s.legacyService)
        if (s.equipment !== null) criteriaScores.equipment_quality.push(s.equipment)
        if (s.overall !== null) criteriaScores.overall_satisfaction.push(s.overall)
    })

    const criteriaRows = [
        {
            no: 1,
            label: 'ระบบยืม-คืนออนไลน์ (ความง่าย ความเสถียร และความครบถ้วนของข้อมูล)',
            stats: computeStats(criteriaScores.system_overall)
        },
        {
            no: 2,
            label: 'ความรวดเร็วในการรับ-คืนอุปกรณ์',
            stats: computeStats(criteriaScores.service_speed)
        },
        {
            no: 3,
            label: 'การให้บริการของเจ้าหน้าที่ (ความสุภาพและการติดต่อสื่อสาร)',
            stats: computeStats(criteriaScores.service_staff)
        },
        {
            no: 4,
            label: 'สภาพและคุณภาพความพร้อมใช้งานของอุปกรณ์',
            stats: computeStats(criteriaScores.equipment_quality)
        },
        {
            no: 5,
            label: 'ความพึงพอใจโดยรวมต่อบริการทั้งหมด',
            stats: computeStats(criteriaScores.overall_satisfaction)
        },
    ]

    // Star distribution (5 -> 1)
    const starCounts: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 }
    evaluations.forEach((e) => {
        const r = Math.min(Math.max(Math.round(e.rating || 1), 1), 5)
        starCounts[r] = (starCounts[r] || 0) + 1
    })

    const starLabels: Record<number, { label: string; color: string }> = {
        5: { label: '5 ดาว (มากที่สุด)', color: '#10b981' },
        4: { label: '4 ดาว (มาก)', color: '#84cc16' },
        3: { label: '3 ดาว (ปานกลาง)', color: '#f59e0b' },
        2: { label: '2 ดาว (น้อย)', color: '#f97316' },
        1: { label: '1 ดาว (น้อยที่สุด)', color: '#ef4444' },
    }

    // Monthly summary grouped chronologically
    const monthlyMap = new Map<string, {
        label: string
        count: number
        sumRating: number
        highCount: number
        commentsCount: number
    }>()

    evaluations.forEach((item) => {
        const d = parseISO(item.created_at)
        if (!isValid(d)) return
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        const existing = monthlyMap.get(key) || {
            label: `${THAI_MONTHS[d.getMonth()]} ${d.getFullYear() + 543}`,
            count: 0,
            sumRating: 0,
            highCount: 0,
            commentsCount: 0,
        }
        existing.count += 1
        existing.sumRating += item.rating || 0
        if (item.rating >= 4) existing.highCount += 1
        if (item.suggestions && item.suggestions.trim().length > 0) existing.commentsCount += 1
        monthlyMap.set(key, existing)
    })

    const monthlyRows = Array.from(monthlyMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, v]) => ({
            ...v,
            avg: v.count > 0 ? v.sumRating / v.count : 0,
            highRate: v.count > 0 ? (v.highCount / v.count) * 100 : 0,
        }))

    const formatScoreCell = (val: number | null) =>
        val !== null ? (Number.isInteger(val) ? String(val) : val.toFixed(1)) : '-'

    let sectionNumber = 3
    const monthlySectionNo = monthlyRows.length > 0 ? ++sectionNumber : 0
    const suggestionsSectionNo = suggestionsList.length > 0 ? ++sectionNumber : 0
    const detailSectionNo = ++sectionNumber

    return `<!DOCTYPE html>
<html lang="th">
<head>
    <meta charset="UTF-8">
    <title>${REPORT_TITLE}</title>
    <style>
        @import url('https://fonts.googleapis.com/css2?family=Sarabun:wght@300;400;600;700&display=swap');

        * { margin: 0; padding: 0; box-sizing: border-box; }

        body {
            font-family: 'Sarabun', 'Noto Sans Thai', sans-serif;
            font-size: 10.5pt;
            line-height: 1.55;
            color: #1f2937;
            padding: 14mm 16mm;
            background: #ffffff;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
        }

        .header {
            text-align: center;
            margin-bottom: 20px;
            padding-bottom: 14px;
            border-bottom: 3px solid #1e40af;
        }

        .title {
            font-size: 15.5pt;
            font-weight: 700;
            color: #1e3a5f;
            margin-bottom: 4px;
        }

        .subtitle {
            font-size: 12pt;
            color: #4b5563;
            margin-bottom: 4px;
        }

        .date-range {
            font-size: 10pt;
            color: #374151;
            margin-top: 4px;
            font-weight: 600;
        }

        .section {
            margin-bottom: 20px;
        }

        .keep-together {
            break-inside: avoid;
            page-break-inside: avoid;
        }

        .section-title {
            font-size: 11.5pt;
            font-weight: 700;
            color: #1e3a5f;
            border-bottom: 2px solid #e5e7eb;
            padding-bottom: 5px;
            margin-bottom: 10px;
            break-after: avoid;
            page-break-after: avoid;
        }

        .stats-grid {
            display: grid;
            grid-template-columns: repeat(4, 1fr);
            gap: 10px;
            margin-bottom: 8px;
        }

        .stat-card {
            border: 1px solid #e5e7eb;
            border-radius: 8px;
            padding: 10px 8px;
            text-align: center;
            background: #f9fafb;
        }

        .stat-value {
            font-size: 18pt;
            font-weight: 700;
            line-height: 1.2;
        }

        .stat-label {
            font-size: 9pt;
            font-weight: 600;
            color: #4b5563;
            margin-top: 3px;
        }

        .stat-sub {
            font-size: 8pt;
            color: #6b7280;
            margin-top: 2px;
        }

        table {
            width: 100%;
            border-collapse: collapse;
            margin-top: 6px;
            font-size: 9.5pt;
        }

        thead {
            display: table-header-group;
        }

        tr {
            break-inside: avoid;
            page-break-inside: avoid;
        }

        th, td {
            padding: 6px 8px;
            text-align: left;
            border-bottom: 1px solid #e5e7eb;
            vertical-align: top;
        }

        th {
            background: #f3f4f6;
            font-weight: 700;
            color: #374151;
            font-size: 8.8pt;
            border-top: 1px solid #d1d5db;
            border-bottom: 1.5px solid #cbd5e1;
        }

        tfoot td {
            background: #f8fafc;
            font-weight: 700;
            border-top: 2px solid #cbd5e1;
            border-bottom: 1.5px solid #cbd5e1;
        }

        .text-right { text-align: right; }
        .text-center { text-align: center; }
        .text-bold { font-weight: 600; }
        .text-amber { color: #d97706; }
        .text-blue { color: #2563eb; }
        .text-green { color: #16a34a; }
        .text-purple { color: #7c3aed; }
        .text-gray { color: #6b7280; }
        .small-muted { font-size: 8pt; color: #6b7280; }

        .badge {
            display: inline-block;
            padding: 1px 7px;
            border-radius: 9999px;
            font-size: 8.5pt;
            font-weight: 600;
            white-space: nowrap;
        }
        .badge-emerald { background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; }
        .badge-green { background: #f0fdf4; color: #15803d; border: 1px solid #bbf7d0; }
        .badge-amber { background: #fffbeb; color: #b45309; border: 1px solid #fde68a; }
        .badge-red { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
        .badge-gray { background: #f3f4f6; color: #4b5563; border: 1px solid #e5e7eb; }

        .bar-track {
            width: 100%;
            height: 10px;
            background: #f3f4f6;
            border-radius: 9999px;
            overflow: hidden;
        }

        .bar-fill {
            height: 100%;
            border-radius: 9999px;
        }

        .footnote {
            margin-top: 6px;
            font-size: 8.2pt;
            color: #6b7280;
        }

        .detail-table {
            font-size: 8.6pt;
        }

        .detail-table th, .detail-table td {
            padding: 5px 6px;
        }

        .footer {
            margin-top: 26px;
            text-align: center;
            font-size: 8.8pt;
            color: #6b7280;
            border-top: 1px solid #e5e7eb;
            padding-top: 10px;
            break-inside: avoid;
            page-break-inside: avoid;
        }

        @page {
            size: A4 portrait;
            margin: 12mm 14mm;
        }

        @media print {
            body { padding: 0; }
        }
    </style>
</head>
<body>
    <div class="header keep-together">
        <div class="title">${REPORT_TITLE}</div>
        <div class="subtitle">${ORGANIZATION}</div>
        <div class="date-range">ช่วงเวลา: ${formatDateRangeLabel(dateRange.start)} - ${formatDateRangeLabel(dateRange.end)}</div>
    </div>

    <!-- 1. Overview KPIs -->
    <div class="section keep-together">
        <div class="section-title">1. สรุปภาพรวมผลการประเมินความพึงพอใจ</div>
        <div class="stats-grid">
            <div class="stat-card">
                <div class="stat-value text-amber">${overallSummary.mean.toFixed(2)}</div>
                <div class="stat-label">คะแนนเฉลี่ยรวม (เต็ม 5.00)</div>
                <div class="stat-sub">ระดับความพึงพอใจ: ${getSatisfactionLevel(overallSummary.mean)}</div>
            </div>
            <div class="stat-card">
                <div class="stat-value text-blue">${total.toLocaleString()}</div>
                <div class="stat-label">จำนวนการประเมินทั้งหมด</div>
                <div class="stat-sub">ร้อยละความพึงพอใจ ${overallSummary.percent.toFixed(1)}%</div>
            </div>
            <div class="stat-card">
                <div class="stat-value text-green">${highRatingRate.toFixed(1)}%</div>
                <div class="stat-label">พึงพอใจมาก-มากที่สุด (4-5 ดาว)</div>
                <div class="stat-sub">${highRatingCount.toLocaleString()} จาก ${total.toLocaleString()} รายการ</div>
            </div>
            <div class="stat-card">
                <div class="stat-value text-purple">${suggestionsList.length.toLocaleString()}</div>
                <div class="stat-label">ข้อเสนอแนะเพิ่มเติม</div>
                <div class="stat-sub">ความคิดเห็นจากผู้ใช้งาน</div>
            </div>
        </div>
    </div>

    <!-- 2. 5-Criteria Breakdown -->
    <div class="section keep-together">
        <div class="section-title">2. ผลคะแนนความพึงพอใจแยกตามหัวข้อการประเมิน</div>
        <table>
            <thead>
                <tr>
                    <th class="text-center" style="width: 44px;">ข้อที่</th>
                    <th>หัวข้อการประเมิน</th>
                    <th class="text-center" style="width: 68px;">ค่าเฉลี่ย (x̄)</th>
                    <th class="text-center" style="width: 64px;">S.D.</th>
                    <th class="text-center" style="width: 68px;">ร้อยละ</th>
                    <th class="text-center" style="width: 86px;">ระดับความพึงพอใจ</th>
                </tr>
            </thead>
            <tbody>
                ${criteriaRows.map((row) => `
                <tr>
                    <td class="text-center">${row.no}</td>
                    <td>${row.label}</td>
                    <td class="text-center text-bold">${row.stats.count > 0 ? row.stats.mean.toFixed(2) : '-'}</td>
                    <td class="text-center text-gray">${row.stats.count > 0 ? row.stats.sd.toFixed(2) : '-'}</td>
                    <td class="text-center">${row.stats.count > 0 ? `${row.stats.percent.toFixed(1)}%` : '-'}</td>
                    <td class="text-center">
                        <span class="badge ${getLevelBadgeClass(row.stats.mean)}">${getSatisfactionLevel(row.stats.mean)}</span>
                    </td>
                </tr>
                `).join('')}
            </tbody>
            <tfoot>
                <tr>
                    <td colspan="2" class="text-center">สรุปค่าเฉลี่ยความพึงพอใจรวมทั้งหมด</td>
                    <td class="text-center text-amber">${overallSummary.mean.toFixed(2)}</td>
                    <td class="text-center">${overallSummary.sd.toFixed(2)}</td>
                    <td class="text-center">${overallSummary.percent.toFixed(1)}%</td>
                    <td class="text-center">
                        <span class="badge ${getLevelBadgeClass(overallSummary.mean)}">${getSatisfactionLevel(overallSummary.mean)}</span>
                    </td>
                </tr>
            </tfoot>
        </table>
        <div class="footnote">
            เกณฑ์การแปลผลค่าเฉลี่ย: 4.51 - 5.00 = มากที่สุด | 3.51 - 4.50 = มาก | 2.51 - 3.50 = ปานกลาง | 1.51 - 2.50 = น้อย | 1.00 - 1.50 = น้อยที่สุด
        </div>
    </div>

    <!-- 3. Star Distribution -->
    <div class="section keep-together">
        <div class="section-title">3. การกระจายตัวของระดับคะแนนความพึงพอใจ</div>
        <table>
            <thead>
                <tr>
                    <th style="width: 140px;">ระดับคะแนน</th>
                    <th>สัดส่วน</th>
                    <th class="text-center" style="width: 90px;">จำนวน (รายการ)</th>
                    <th class="text-center" style="width: 80px;">ร้อยละ (%)</th>
                </tr>
            </thead>
            <tbody>
                ${[5, 4, 3, 2, 1].map((star) => {
                    const count = starCounts[star] || 0
                    const pct = total > 0 ? (count / total) * 100 : 0
                    const meta = starLabels[star]
                    return `
                    <tr>
                        <td class="text-bold">${meta.label}</td>
                        <td style="vertical-align: middle;">
                            <div class="bar-track">
                                <div class="bar-fill" style="width: ${pct.toFixed(1)}%; background: ${meta.color};"></div>
                            </div>
                        </td>
                        <td class="text-center text-bold">${count.toLocaleString()}</td>
                        <td class="text-center">${pct.toFixed(1)}%</td>
                    </tr>
                    `
                }).join('')}
            </tbody>
            <tfoot>
                <tr>
                    <td colspan="2" class="text-center">รวมทั้งหมด</td>
                    <td class="text-center">${total.toLocaleString()}</td>
                    <td class="text-center">100.0%</td>
                </tr>
            </tfoot>
        </table>
    </div>

    ${monthlyRows.length > 0 ? `
    <!-- Monthly Summary -->
    <div class="section keep-together">
        <div class="section-title">${monthlySectionNo}. สรุปผลการประเมินจำแนกรายเดือน</div>
        <table>
            <thead>
                <tr>
                    <th>เดือน / ปี (พ.ศ.)</th>
                    <th class="text-center">จำนวนประเมิน (รายการ)</th>
                    <th class="text-center">คะแนนเฉลี่ย (x̄)</th>
                    <th class="text-center">พึงพอใจ 4-5 ดาว (%)</th>
                    <th class="text-center">ข้อเสนอแนะ (รายการ)</th>
                    <th class="text-center">ระดับความพึงพอใจ</th>
                </tr>
            </thead>
            <tbody>
                ${monthlyRows.map((m) => `
                <tr>
                    <td class="text-bold">${escapeHtml(m.label)}</td>
                    <td class="text-center text-blue text-bold">${m.count.toLocaleString()}</td>
                    <td class="text-center text-bold">${m.avg.toFixed(2)}</td>
                    <td class="text-center text-green">${m.highRate.toFixed(1)}%</td>
                    <td class="text-center">${m.commentsCount.toLocaleString()}</td>
                    <td class="text-center">
                        <span class="badge ${getLevelBadgeClass(m.avg)}">${getSatisfactionLevel(m.avg)}</span>
                    </td>
                </tr>
                `).join('')}
            </tbody>
            <tfoot>
                <tr>
                    <td>รวมทั้งหมด</td>
                    <td class="text-center text-blue">${total.toLocaleString()}</td>
                    <td class="text-center text-amber">${overallSummary.mean.toFixed(2)}</td>
                    <td class="text-center text-green">${highRatingRate.toFixed(1)}%</td>
                    <td class="text-center">${suggestionsList.length.toLocaleString()}</td>
                    <td class="text-center">
                        <span class="badge ${getLevelBadgeClass(overallSummary.mean)}">${getSatisfactionLevel(overallSummary.mean)}</span>
                    </td>
                </tr>
            </tfoot>
        </table>
    </div>
    ` : ''}

    ${suggestionsList.length > 0 ? `
    <!-- Suggestions -->
    <div class="section">
        <div class="section-title">${suggestionsSectionNo}. ข้อเสนอแนะและความคิดเห็นจากผู้ใช้งาน (${suggestionsList.length.toLocaleString()} รายการ)</div>
        <table class="detail-table">
            <thead>
                <tr>
                    <th class="text-center" style="width: 36px;">ที่</th>
                    <th style="width: 82px;">วันที่</th>
                    <th style="width: 140px;">อุปกรณ์</th>
                    <th class="text-center" style="width: 58px;">คะแนน</th>
                    <th>ข้อเสนอแนะ</th>
                </tr>
            </thead>
            <tbody>
                ${suggestionsList.map((item, idx) => `
                <tr>
                    <td class="text-center">${idx + 1}</td>
                    <td>${formatThaiDate(item.created_at)}</td>
                    <td>
                        <div class="text-bold">${escapeHtml(item.loanRequests?.equipment?.name || '-')}</div>
                        ${item.loanRequests?.equipment?.equipment_number
                            ? `<div class="small-muted">#${escapeHtml(item.loanRequests.equipment.equipment_number)}</div>`
                            : ''}
                    </td>
                    <td class="text-center text-bold">${item.rating}.0</td>
                    <td>${escapeHtml(item.suggestions)}</td>
                </tr>
                `).join('')}
            </tbody>
        </table>
    </div>
    ` : ''}

    <!-- Detailed Evaluation Records -->
    <div class="section">
        <div class="section-title">${detailSectionNo}. รายละเอียดผลการประเมินทั้งหมดในช่วงเวลา (${total.toLocaleString()} รายการ)</div>
        <table class="detail-table">
            <thead>
                <tr>
                    <th class="text-center" style="width: 32px;">ที่</th>
                    <th style="width: 74px;">วันที่</th>
                    <th style="width: 120px;">ผู้ประเมิน</th>
                    <th>อุปกรณ์</th>
                    <th class="text-center" style="width: 38px;">ระบบ</th>
                    <th class="text-center" style="width: 42px;">รับ-คืน</th>
                    <th class="text-center" style="width: 38px;">จนท.</th>
                    <th class="text-center" style="width: 42px;">อุปกรณ์</th>
                    <th class="text-center" style="width: 42px;">ภาพรวม</th>
                    <th class="text-center" style="width: 42px;">เฉลี่ย</th>
                </tr>
            </thead>
            <tbody>
                ${evaluations.map((item, idx) => {
                    const s = extractItemScores(item)
                    const fullName = `${item.profiles?.first_name || ''} ${item.profiles?.last_name || ''}`.trim() || '-'
                    const speedDisplay = s.speed ?? s.legacyService
                    const staffDisplay = s.staff ?? s.legacyService
                    return `
                    <tr>
                        <td class="text-center">${idx + 1}</td>
                        <td>${formatThaiDate(item.created_at)}</td>
                        <td>
                            <div class="text-bold">${escapeHtml(fullName)}</div>
                        </td>
                        <td>
                            <div class="text-bold">${escapeHtml(item.loanRequests?.equipment?.name || '-')}</div>
                            ${item.loanRequests?.equipment?.equipment_number
                                ? `<div class="small-muted">#${escapeHtml(item.loanRequests.equipment.equipment_number)}</div>`
                                : ''}
                        </td>
                        <td class="text-center">${formatScoreCell(s.system)}</td>
                        <td class="text-center">${formatScoreCell(speedDisplay)}</td>
                        <td class="text-center">${formatScoreCell(staffDisplay)}</td>
                        <td class="text-center">${formatScoreCell(s.equipment)}</td>
                        <td class="text-center">${formatScoreCell(s.overall)}</td>
                        <td class="text-center text-bold">${item.rating}.0</td>
                    </tr>
                    `
                }).join('')}
            </tbody>
        </table>
    </div>

    <div class="footer">
        พิมพ์เมื่อ: ${formatThaiDateTime(new Date())} | ${ORGANIZATION}<br>
        <span style="font-size: 8pt; color: #9ca3af;">* เลือก "Save as PDF" หรือ "บันทึกเป็น PDF" ในหน้าต่างพิมพ์ เพื่อบันทึกเป็นไฟล์ PDF</span>
    </div>
</body>
</html>`
}

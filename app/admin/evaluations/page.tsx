'use client'

import { useState, useMemo, useDeferredValue } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getSupabaseBrowserClient } from '@/lib/supabase-helpers'
import AdminPageHeader from '@/components/admin/AdminPageHeader'
import { Calendar, Download } from 'lucide-react'
import { format, subDays, startOfMonth, endOfDay, startOfDay, parseISO, isValid } from 'date-fns'
import dynamic from 'next/dynamic'

import type {
    RatingFilter,
    EvaluationItem,
    DateRange,
    EvaluationStats
} from './types'

import EvaluationStatsCards from './_components/EvaluationStatsCards'
import EvaluationSectionAverages from './_components/EvaluationSectionAverages'
import CompletedEvaluationsTab from './_components/CompletedEvaluationsTab'
import EvaluationFilterBar from './_components/EvaluationFilterBar'

const EvaluationCharts = dynamic(() => import('@/components/admin/EvaluationCharts'), {
    ssr: false,
    loading: () => (
        <div className="h-[300px] animate-pulse bg-gray-100/50 rounded-xl mb-6 border border-gray-200/50 backdrop-blur-sm" />
    ),
})

const EvaluationPDFExport = dynamic(() => import('./_components/EvaluationPDFExport'), {
    ssr: false,
    loading: () => <div className="h-9 w-32 bg-gray-100 rounded-xl animate-pulse" />,
})

type DatePreset = '7days' | '30days' | 'thisMonth' | 'allTime'

export default function EvaluationsPage() {
    const [searchTerm, setSearchTerm] = useState('')
    const deferredSearchTerm = useDeferredValue(searchTerm)
    const [expandedRows, setExpandedRows] = useState<string[]>([])
    const [showScoringInfo, setShowScoringInfo] = useState(false)
    const [ratingFilter, setRatingFilter] = useState<RatingFilter>('all')
    const [dateRange, setDateRange] = useState<DateRange>({
        start: format(subDays(new Date(), 30), 'yyyy-MM-dd'),
        end: format(new Date(), 'yyyy-MM-dd')
    })
    const [currentPage, setCurrentPage] = useState(1)
    const [pageSize, setPageSize] = useState(10)

    // Fetch completed evaluations within date range
    const { data: evaluations = [], isLoading } = useQuery<EvaluationItem[]>({
        queryKey: ['admin-evaluations', dateRange.start, dateRange.end],
        queryFn: async () => {
            const client = getSupabaseBrowserClient()
            if (!client) return []

            const parsedStart = parseISO(dateRange.start)
            const parsedEnd = parseISO(dateRange.end)
            if (!isValid(parsedStart) || !isValid(parsedEnd)) return []

            const startDate = startOfDay(parsedStart).toISOString()
            const endDate = endOfDay(parsedEnd).toISOString()

            const { data, error } = await client
                .from('evaluations')
                .select(`
                    *,
                    profiles!evaluations_user_id_fkey(first_name, last_name, email, avatar_url),
                    loanRequests:loan_id(
                        id,
                        equipment:equipment_id(name, equipment_number)
                    )
                `)
                .gte('created_at', startDate)
                .lte('created_at', endDate)
                .order('created_at', { ascending: false })

            if (error) {
                console.error('Error fetching evaluations:', error)
                return []
            }

            return (data || []) as EvaluationItem[]
        }
    })

    // Compute Stats from current fetched date range
    const stats: EvaluationStats = useMemo(() => {
        if (!evaluations.length) {
            return { avg: 0, total: 0, comments: 0, highRatingCount: 0, sectionAvgs: {} }
        }

        const total = evaluations.length
        const sum = evaluations.reduce((acc, curr) => acc + (curr.rating || 0), 0)
        const avg = sum / total
        const comments = evaluations.filter(e => e.suggestions && e.suggestions.trim().length > 0).length
        const highRatingCount = evaluations.filter(e => e.rating >= 4).length

        const sectionAvgs = evaluations.reduce((acc: Record<string, { sum: number; count: number }>, curr) => {
            const details = curr.details || {}
            const addScore = (category: string, score: number) => {
                if (!acc[category]) acc[category] = { sum: 0, count: 0 }
                if (score > 0) {
                    acc[category].sum += score
                    acc[category].count++
                }
            }

            if (details.system_overall !== undefined) {
                addScore('system', details.system_overall || 0)
                addScore('service', details.service_speed || 0)
                addScore('service', details.service_staff || 0)
                addScore('equipment', details.equipment_quality || 0)
                addScore('overall', details.overall_satisfaction || 0)
            } else {
                const addScores = (category: string) => {
                    const cat = details[category] || {}
                    Object.values(cat).forEach((score: any) => {
                        if (!acc[category]) acc[category] = { sum: 0, count: 0 }
                        if (typeof score === 'number' && score > 0) {
                            acc[category].sum += score
                            acc[category].count++
                        }
                    })
                }
                addScores('system')
                addScores('service')
                addScores('equipment')
                if (curr.rating > 0) {
                    addScore('overall', curr.rating)
                }
            }
            return acc
        }, {})

        return { avg, total, comments, highRatingCount, sectionAvgs }
    }, [evaluations])

    const toggleExpand = (id: string) => {
        setExpandedRows(prev =>
            prev.includes(id) ? prev.filter(rowId => rowId !== id) : [...prev, id]
        )
    }

    const handleDateStartChange = (value: string) => {
        if (!value) return
        setDateRange(prev => ({
            start: value,
            end: value > prev.end ? value : prev.end
        }))
        setCurrentPage(1)
    }

    const handleDateEndChange = (value: string) => {
        if (!value) return
        setDateRange(prev => ({
            start: value < prev.start ? value : prev.start,
            end: value
        }))
        setCurrentPage(1)
    }

    // Client-side quick filter presets
    const handleSetDateRangePreset = (preset: DatePreset) => {
        const end = new Date()
        let start = new Date()
        if (preset === '7days') {
            start = subDays(end, 7)
        } else if (preset === '30days') {
            start = subDays(end, 30)
        } else if (preset === 'thisMonth') {
            start = startOfMonth(end)
        } else if (preset === 'allTime') {
            start = new Date('2025-01-01')
        }

        setDateRange({
            start: format(start, 'yyyy-MM-dd'),
            end: format(end, 'yyyy-MM-dd')
        })
        setCurrentPage(1)
    }

    const handleSearchChange = (term: string) => {
        setSearchTerm(term)
        setCurrentPage(1)
    }

    const handleRatingFilterChange = (filter: RatingFilter) => {
        setRatingFilter(filter)
        setCurrentPage(1)
    }

    const handlePageSizeChange = (size: number) => {
        setPageSize(size)
        setCurrentPage(1)
    }

    // Filter evaluations by search term and score filter
    const filteredEvaluations = useMemo(() => {
        if (!evaluations.length) return []

        return evaluations.filter((e) => {
            const searchLower = deferredSearchTerm.toLowerCase()
            const matchesSearch = !deferredSearchTerm || (
                e.profiles?.first_name?.toLowerCase().includes(searchLower) ||
                e.profiles?.last_name?.toLowerCase().includes(searchLower) ||
                e.profiles?.email?.toLowerCase().includes(searchLower) ||
                e.loanRequests?.equipment?.name?.toLowerCase().includes(searchLower) ||
                e.loanRequests?.equipment?.equipment_number?.toLowerCase().includes(searchLower)
            )

            let matchesRating = true
            if (ratingFilter === 'high') {
                matchesRating = e.rating >= 4
            } else if (ratingFilter === 'medium') {
                matchesRating = e.rating === 3
            } else if (ratingFilter === 'low') {
                matchesRating = e.rating <= 2
            }

            return matchesSearch && matchesRating
        })
    }, [evaluations, deferredSearchTerm, ratingFilter])

    // Sanitization logic to prevent CSV formula injection (CWE-1236)
    const sanitizeCSVField = (val: any) => {
        if (val === null || val === undefined) return ''
        const str = String(val).trim()
        if (str.startsWith('=') || str.startsWith('+') || str.startsWith('-') || str.startsWith('@')) {
            return `'${str}`
        }
        return str
    }

    const handleExportCSV = () => {
        if (!filteredEvaluations.length) return

        const headers = [
            'วันที่',
            'ผู้ประเมิน',
            'อีเมล',
            'อุปกรณ์',
            'รหัสครุภัณฑ์',
            'คะแนนรวม',
            'ระบบออนไลน์ (1-5)',
            'ความเร็วรับ-คืน (1-5)',
            'การบริการเจ้าหน้าที่ (1-5)',
            'คุณภาพอุปกรณ์ (1-5)',
            'ความพึงพอใจภาพรวม (1-5)',
            'ข้อเสนอแนะ'
        ]
        const csvContent = [
            headers.join(','),
            ...filteredEvaluations.map((item) => {
                const d = item.details || {}
                const systemScore = d.system_overall ?? (d.system ? Object.values(d.system)[0] : '') ?? ''
                const speedScore = d.service_speed ?? ''
                const staffScore = d.service_staff ?? ''
                const equipScore = d.equipment_quality ?? (d.equipment ? Object.values(d.equipment)[0] : '') ?? ''
                const overallScore = d.overall_satisfaction ?? item.rating ?? ''

                return [
                    `"${format(parseISO(item.created_at), 'dd/MM/yyyy HH:mm')}"`,
                    `"${sanitizeCSVField(`${item.profiles?.first_name || ''} ${item.profiles?.last_name || ''}`).replace(/"/g, '""')}"`,
                    `"${sanitizeCSVField(item.profiles?.email || '').replace(/"/g, '""')}"`,
                    `"${sanitizeCSVField(item.loanRequests?.equipment?.name || '').replace(/"/g, '""')}"`,
                    `"${sanitizeCSVField(item.loanRequests?.equipment?.equipment_number || '').replace(/"/g, '""')}"`,
                    item.rating,
                    systemScore,
                    speedScore,
                    staffScore,
                    equipScore,
                    overallScore,
                    `"${sanitizeCSVField(item.suggestions || '').replace(/"/g, '""')}"`
                ].join(',')
            })
        ].join('\n')

        const blob = new Blob([`\uFEFF${csvContent}`], { type: 'text/csv;charset=utf-8;' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.setAttribute('download', `evaluations_export_${dateRange.start}_to_${dateRange.end}.csv`)
        document.body.appendChild(link)
        link.click()
        document.body.removeChild(link)
        URL.revokeObjectURL(url)
    }

    const formatDate = (date: string) => {
        return new Date(date).toLocaleDateString('th-TH', {
            year: 'numeric', month: 'short', day: 'numeric',
            hour: '2-digit', minute: '2-digit'
        })
    }

    // Compute star distribution counts from evaluations in date range
    const { starDistribution, starTotal } = useMemo(() => {
        const counts: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 }
        if (!evaluations.length) return { starDistribution: counts, starTotal: 0 }

        const baseEvaluations = deferredSearchTerm
            ? evaluations.filter((e) => {
                const searchLower = deferredSearchTerm.toLowerCase()
                return (
                    e.profiles?.first_name?.toLowerCase().includes(searchLower) ||
                    e.profiles?.last_name?.toLowerCase().includes(searchLower) ||
                    e.profiles?.email?.toLowerCase().includes(searchLower) ||
                    e.loanRequests?.equipment?.name?.toLowerCase().includes(searchLower) ||
                    e.loanRequests?.equipment?.equipment_number?.toLowerCase().includes(searchLower)
                )
            })
            : evaluations

        baseEvaluations.forEach((e) => {
            const r = Math.min(Math.max(Math.round(e.rating || 1), 1), 5)
            counts[r] = (counts[r] || 0) + 1
        })
        return { starDistribution: counts, starTotal: baseEvaluations.length }
    }, [evaluations, deferredSearchTerm])

    const presets: { label: string; value: DatePreset }[] = [
        { label: '7 วัน', value: '7days' },
        { label: '30 วัน', value: '30days' },
        { label: 'เดือนนี้', value: 'thisMonth' },
        { label: 'ทั้งหมด', value: 'allTime' },
    ]

    return (
        <div className="space-y-6 animate-in fade-in duration-300">
            <AdminPageHeader
                title="ผลการประเมินการใช้งาน"
                subtitle="ดูคะแนนความพึงพอใจ ข้อเสนอแนะ และส่งออกรายงานตามช่วงเวลาที่กำหนด"
            />

            {/* Date Range & Export Toolbar */}
            <div className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-gray-200 flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center flex-wrap">
                    <div className="flex items-center gap-2 text-gray-700">
                        <Calendar className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold">ช่วงเวลาผลลัพธ์:</span>
                    </div>
                    <div className="flex items-center gap-2">
                        <input
                            type="date"
                            aria-label="วันที่เริ่มต้น"
                            value={dateRange.start}
                            max={dateRange.end}
                            onChange={(e) => handleDateStartChange(e.target.value)}
                            className="px-3 py-1.5 border border-gray-300 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-gray-50/50"
                        />
                        <span className="text-gray-400 text-sm">ถึง</span>
                        <input
                            type="date"
                            aria-label="วันที่สิ้นสุด"
                            value={dateRange.end}
                            min={dateRange.start}
                            onChange={(e) => handleDateEndChange(e.target.value)}
                            className="px-3 py-1.5 border border-gray-300 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-gray-50/50"
                        />
                    </div>
                    <div className="flex gap-1.5 flex-wrap">
                        {presets.map((btn) => (
                            <button
                                key={btn.value}
                                type="button"
                                onClick={() => handleSetDateRangePreset(btn.value)}
                                className="px-2.5 py-1 text-xs border border-gray-200 rounded-lg hover:bg-blue-50 hover:text-blue-600 hover:border-blue-200 transition-colors font-medium text-gray-600 bg-white"
                            >
                                {btn.label}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                    <EvaluationPDFExport
                        evaluations={evaluations}
                        dateRange={dateRange}
                        isLoading={isLoading}
                        buttonText="ส่งออก PDF"
                    />
                    <button
                        type="button"
                        onClick={handleExportCSV}
                        disabled={filteredEvaluations.length === 0}
                        className="flex items-center justify-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium shadow-sm hover:shadow"
                    >
                        <Download className="w-4 h-4" />
                        <span>ส่งออก CSV</span>
                    </button>
                </div>
            </div>

            {/* 1. Stats Cards */}
            <EvaluationStatsCards stats={stats} />

            {/* 2. Charts Section */}
            {filteredEvaluations.length > 0 && (
                <EvaluationCharts
                    evaluations={filteredEvaluations}
                    dateRange={dateRange}
                />
            )}

            {/* 3. Section Averages + Star Distribution + Scoring Guide */}
            <EvaluationSectionAverages
                sectionAvgs={stats.sectionAvgs}
                starDistribution={starDistribution}
                starTotal={starTotal}
                showScoringInfo={showScoringInfo}
                setShowScoringInfo={setShowScoringInfo}
            />

            {/* 4. Completed Evaluations List */}
            <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden">
                <EvaluationFilterBar
                    searchTerm={searchTerm}
                    setSearchTerm={handleSearchChange}
                    ratingFilter={ratingFilter}
                    setRatingFilter={handleRatingFilterChange}
                    pageSize={pageSize}
                    setPageSize={handlePageSizeChange}
                />

                <CompletedEvaluationsTab
                    evaluations={filteredEvaluations}
                    isLoading={isLoading}
                    currentPage={currentPage}
                    pageSize={pageSize}
                    setCurrentPage={setCurrentPage}
                    expandedRows={expandedRows}
                    toggleExpand={toggleExpand}
                    formatDate={formatDate}
                />
            </div>
        </div>
    )
}

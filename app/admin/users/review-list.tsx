'use client'

import { useState } from 'react'
import { BORROWER_TYPE_LABELS as labels } from '@/lib/borrower-type'
import { applicantName, missingIdNotice, type ReviewRow } from './review'
import ReviewDialog, { type ReviewDecision } from './review-dialog'

const status = { pending: 'รออนุมัติบัญชี', rejected: 'บัญชีถูกปฏิเสธ', approved: 'บัญชีอนุมัติแล้ว' }
const date = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium' })

export default function ReviewList({ rows }: { rows: ReviewRow[] }) {
    const [search, setSearch] = useState('')
    const [filter, setFilter] = useState('')
    const [checked, setChecked] = useState<string[]>([])
    const [decision, setDecision] = useState<ReviewDecision | null>(null)
    const [failures, setFailures] = useState<string[]>([])
    const visible = rows.filter(row => (!filter || row.status === filter)
        && (applicantName(row) + ' ' + row.email).toLowerCase().includes(search.trim().toLowerCase()))
    const selected = visible.filter(row => row.status === 'approved' && checked.includes(row.user_type_request_id))

    return (
        <section aria-label="คำขอที่รอตรวจ" className="space-y-3 text-sm text-gray-800">
            <div className="flex flex-wrap gap-2">
                <input type="search" aria-label="ค้นหาชื่อหรืออีเมลในหน้านี้" placeholder="ค้นหาชื่อหรืออีเมลในหน้านี้"
                    className="min-w-0 grow rounded-lg border border-gray-300 bg-white px-3 py-2"
                    value={search} onChange={e => { setSearch(e.target.value); setChecked([]) }} />
                <select aria-label="สถานะบัญชีในหน้านี้" className="rounded-lg border border-gray-300 bg-white px-3 py-2"
                    value={filter} onChange={e => { setFilter(e.target.value); setChecked([]) }}>
                    <option value="">ทุกสถานะในหน้านี้</option>
                    {Object.entries(status).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
            </div>
            {failures.length > 0 && (
                <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">
                    <button className="float-right px-2 underline" onClick={() => setFailures([])}>ปิด</button>
                    <p className="font-semibold">กรุณาตรวจผลอีกครั้ง</p>
                    {failures.map((text, i) => <p key={i}>{text}</p>)}
                </div>
            )}
            <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-blue-50 p-3 text-blue-900">
                <p>เลือกเฉพาะคำขอที่ตรวจแล้วในหน้านี้</p>
                <button disabled={!selected.length} onClick={() => setDecision({ kind: 'approve', rows: selected })}
                    className="rounded-lg bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800 disabled:opacity-50">
                    ทบทวนก่อนอนุมัติ ({selected.length})
                </button>
            </div>
            <ul className="divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-200 bg-white">
                {visible.length === 0 && <li className="p-8 text-center text-gray-500">ไม่พบคำขอที่รอตรวจ</li>}
                {visible.map(row => {
                    const id = row.user_type_request_id
                    const previous = row.user_type || row.legacy_user_type
                    const lastLoan = row.history[0]?.start_date
                    return (
                        <li key={id} className={`flex items-start gap-3 p-4 ${checked.includes(id) ? 'bg-blue-50/50' : ''}`}>
                            <input type="checkbox" aria-label={`ตรวจแล้ว ${applicantName(row)} ขอเป็น${labels[row.pending_user_type]}`}
                                className="mt-1 size-5 shrink-0 accent-blue-700"
                                disabled={row.status !== 'approved'} checked={row.status === 'approved' && checked.includes(id)}
                                onChange={e => setChecked(e.target.checked ? [...checked, id] : checked.filter(item => item !== id))} />
                            <div className="grid min-w-0 flex-1 items-center gap-3 xl:grid-cols-[1.4fr_1fr_auto]">
                                <div className="break-words">
                                    <p className="font-semibold">{applicantName(row)}</p>
                                    <p className="text-gray-600">{row.email}</p>
                                    <p>{row.departments?.name || 'ไม่ระบุหน่วยงาน'}</p>
                                    {row.missingUserId && <p className="text-amber-800">{missingIdNotice}</p>}
                                </div>
                                <div>
                                    <p className="font-semibold text-blue-800">ขอเป็น{labels[row.pending_user_type]}</p>
                                    {previous && <p>{row.user_type ? 'ปัจจุบัน' : 'เดิมก่อนตรวจ'} · {labels[previous]}</p>}
                                    <p className="text-gray-600">{lastLoan ? 'ยืมปกติล่าสุด ' + date.format(new Date(lastLoan)) : 'ไม่พบการยืมปกติ'}</p>
                                </div>
                                <div className="flex flex-wrap items-center gap-2 xl:justify-end">
                                    {row.status === 'approved' ? (
                                        <button className="rounded-lg bg-emerald-700 px-3 py-2 text-white hover:bg-emerald-800"
                                            onClick={() => setDecision({ kind: 'approve', rows: [row] })}>อนุมัติประเภท</button>
                                    ) : row.status === 'pending' && !row.user_type ? (
                                        <button className="rounded-lg border border-blue-300 px-3 py-2 text-blue-800"
                                            onClick={() => setDecision({ kind: 'account', row })}>ตรวจบัญชีและประเภท</button>
                                    ) : <span className="text-amber-800">{status[row.status]}</span>}
                                    <button className="rounded-lg px-3 py-2 text-red-700 hover:bg-red-50"
                                        onClick={() => setDecision({ kind: 'reject', row })}>ปฏิเสธประเภท</button>
                                </div>
                            </div>
                        </li>
                    )
                })}
            </ul>
            {decision && <ReviewDialog decision={decision} cancel={() => setDecision(null)}
                done={messages => { setDecision(null); setChecked([]); setFailures(messages) }} />}
        </section>
    )
}

'use client'

import { useState, type FormEvent } from 'react'
import { requestBorrowerTypeAction } from '@/app/register/actions'
import { BORROWER_TYPES, BORROWER_TYPE_LABELS, isBorrowerType } from '@/lib/borrower-type'

export type BorrowerTypeProfile = {
    user_type?: string | null
    pending_user_type?: string | null
    legacy_user_type?: string | null
    rejected_user_type?: string | null
    user_type_reject_reason?: string | null
}

export function BorrowerTypeStatus({ profile }: { profile: BorrowerTypeProfile }) {
    const active = isBorrowerType(profile.user_type) ? BORROWER_TYPE_LABELS[profile.user_type] : null
    const pending = isBorrowerType(profile.pending_user_type) ? BORROWER_TYPE_LABELS[profile.pending_user_type] : null
    const rejected = isBorrowerType(profile.rejected_user_type) ? BORROWER_TYPE_LABELS[profile.rejected_user_type] : null

    return (
        <div className="space-y-2 text-sm text-gray-700 dark:text-slate-200">
            <dl className="space-y-2">
                <div>
                    <dt>ประเภทผู้ยืมที่ได้รับอนุมัติ</dt>
                    <dd className="font-semibold">{active ?? 'ยังไม่มีประเภทที่อนุมัติ'}</dd>
                </div>
                {!active && isBorrowerType(profile.legacy_user_type) && (
                    <div>
                        <dt>ประเภทเดิมก่อนตรวจสอบ</dt>
                        <dd>{BORROWER_TYPE_LABELS[profile.legacy_user_type]}</dd>
                    </div>
                )}
            </dl>
            {pending && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900 dark:bg-amber-950/60 dark:text-amber-100">
                    รออนุมัติประเภท{pending}จากผู้ดูแลระบบ
                    {active ? ' ระบบยังใช้ประเภทที่อนุมัติไว้' : ' จะเริ่มยืมและจองได้หลังอนุมัติ'}
                </p>
            )}
            {!pending && rejected && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-red-800 dark:bg-red-950/60 dark:text-red-100">
                    <p>คำขอประเภท{rejected}ถูกปฏิเสธ</p>
                    {profile.user_type_reject_reason && <p>{profile.user_type_reject_reason}</p>}
                </div>
            )}
        </div>
    )
}

export default function BorrowerTypeRequest({
    profile, refreshProfile
}: {
    profile: BorrowerTypeProfile
    refreshProfile: () => void
}) {
    const [selected, setSelected] = useState('')
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState('')
    const [message, setMessage] = useState('')
    const options = BORROWER_TYPES.filter(type => type !== profile.user_type && type !== profile.pending_user_type)
    const canSubmit = options.some(type => type === selected)

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        if (!canSubmit || submitting) return
        setSubmitting(true)
        setError('')
        setMessage('')
        try {
            const result = await requestBorrowerTypeAction(selected)
            if (result.error) {
                setError(result.error)
                return
            }

            setSelected('')
            setMessage('ส่งคำขอให้ผู้ดูแลระบบตรวจสอบแล้ว')
            refreshProfile()
        } catch {
            setError('ส่งคำขอประเภทผู้ยืมไม่สำเร็จ กรุณาลองใหม่')
        } finally {
            setSubmitting(false)
        }
    }

    return (
        <section className="mt-6 space-y-4 rounded-2xl border border-gray-100 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-semibold text-gray-900 dark:text-slate-100">ประเภทผู้ยืม</h2>
                {profile.pending_user_type && (
                    <button type="button" onClick={refreshProfile} className="text-sm text-blue-700 underline dark:text-blue-300">
                        ตรวจสอบสถานะ
                    </button>
                )}
            </div>
            <BorrowerTypeStatus profile={profile} />
            <form onSubmit={submit} className="space-y-2">
                <label htmlFor="borrower-type-request" className="block text-sm font-medium text-gray-700 dark:text-slate-300">
                    ประเภทผู้ยืมที่ขออนุมัติ
                </label>
                <div className="flex flex-wrap gap-2">
                    <select
                        id="borrower-type-request"
                        required
                        value={canSubmit ? selected : ''}
                        disabled={submitting}
                        onChange={event => setSelected(event.target.value)}
                        className="min-w-40 rounded-lg border border-gray-300 bg-white px-3 py-2 text-gray-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    >
                        <option value="">เลือกประเภทผู้ยืม</option>
                        {options.map(type => <option key={type} value={type}>{BORROWER_TYPE_LABELS[type]}</option>)}
                    </select>
                    <button
                        type="submit"
                        disabled={!canSubmit || submitting}
                        className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                        {submitting ? 'กำลังส่งคำขอ…' : 'ส่งคำขออนุมัติ'}
                    </button>
                </div>
                {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
                {message && <p role="status" className="text-sm text-green-700 dark:text-green-300">{message}</p>}
            </form>
        </section>
    )
}

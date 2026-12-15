import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { useToast } from '@/components/ui/toast'
import { BORROWER_TYPE_LABELS as labels } from '@/lib/borrower-type'
import { approveBorrowerTypeRequests, reviewBorrowerTypeRequest, updateUserStatus } from './actions'
import { applicantName, missingIdNotice, type ReviewRow } from './review'

export type ReviewDecision =
    | { kind: 'approve'; rows: ReviewRow[] }
    | { kind: 'reject' | 'account'; row: ReviewRow }

const title = { approve: 'อนุมัติประเภทผู้ยืม', reject: 'ปฏิเสธประเภทผู้ยืม', account: 'อนุมัติบัญชีและประเภทผู้ยืม' }
const unknownResult = 'ตรวจสอบผลไม่ได้ กรุณาโหลดข้อมูลใหม่ก่อนทำรายการอีกครั้ง'

export default function ReviewDialog({ decision, cancel, done }: {
    decision: ReviewDecision
    cancel: () => void
    done: (messages: string[]) => void
}) {
    const dialog = useRef<HTMLDialogElement>(null)
    const [busy, setBusy] = useState(false)
    const toast = useToast()
    const router = useRouter()
    const rows = decision.kind === 'approve' ? decision.rows : [decision.row]

    useEffect(() => {
        const element = dialog.current!
        element.showModal()
        return () => element.close()
    }, [])

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        try {
            if (decision.kind === 'approve') {
                const result = await approveBorrowerTypeRequests(rows.map(row => ({
                    userId: row.id, requestId: row.user_type_request_id,
                })))
                if ('error' in result) return done([result.error])
                if (result.failures.length) {
                    toast.warning(`อนุมัติแล้ว ${result.count} จาก ${rows.length} ราย กรุณาตรวจรายการที่เหลือ`)
                    return done(result.failures.map(failure => {
                        const row = rows.find(item => item.id === failure.userId)!
                        return `${applicantName(row)} (${row.email}) — ${failure.error}`
                    }))
                }
            } else {
                const { id, user_type_request_id: requestId } = decision.row
                const result = decision.kind === 'reject'
                    ? await reviewBorrowerTypeRequest(id, requestId, 'reject', String(new FormData(event.currentTarget).get('reason') ?? '').trim())
                    : await updateUserStatus({ userId: id, requestId, expectedStatus: 'pending', isTypeApproved: false }, 'approved')
                if (result.error) return done([result.error])
            }
            toast.success(`${title[decision.kind]}แล้ว ${rows.length} ราย`)
            done([])
        } catch {
            done([unknownResult])
        } finally {
            router.refresh()
        }
    }

    return (
        <dialog ref={dialog} aria-labelledby="review-title" onCancel={e => { e.preventDefault(); if (!busy) cancel() }}
            className="m-auto w-[min(92vw,32rem)] rounded-2xl bg-white p-5 text-gray-900 shadow-xl backdrop:bg-black/40">
            <form onSubmit={submit} className="space-y-4">
                <h2 id="review-title" className="text-lg font-semibold">{title[decision.kind]} {rows.length} ราย</h2>
                <p>{decision.kind === 'account'
                    ? 'จะเปิดใช้งานบัญชีพร้อมอนุมัติประเภทและส่งการแจ้งเตือน'
                    : 'ตรวจชื่อและประเภทอีกครั้ง การดำเนินการนี้จะคงสถานะบัญชีเดิม'}</p>
                <ul className="max-h-[42dvh] divide-y divide-gray-200 overflow-y-auto rounded-lg bg-gray-50 px-3">
                    {rows.map(row => (
                        <li key={row.user_type_request_id} className="break-words py-3">
                            <strong>{applicantName(row)} · {labels[row.pending_user_type]}</strong>
                            <p>{row.email}</p>
                            <p>{row.departments?.name || 'ไม่ระบุหน่วยงาน'}</p>
                            {row.missingUserId && <p className="text-amber-800">{missingIdNotice}</p>}
                        </li>
                    ))}
                </ul>
                {decision.kind === 'reject' && (
                    <label className="block">เหตุผลที่ปฏิเสธ (ไม่บังคับ)
                        <textarea name="reason" maxLength={500} className="mt-1 block w-full rounded-lg border p-2" />
                    </label>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                    <button type="button" disabled={busy} onClick={cancel} className="rounded-lg border px-3 py-2">ยกเลิก</button>
                    <button disabled={busy} className={`rounded-lg px-3 py-2 text-white disabled:opacity-50 ${decision.kind === 'reject' ? 'bg-red-700' : 'bg-blue-700'}`}>
                        {busy ? 'กำลังบันทึก…' : 'ยืนยัน' + title[decision.kind]}
                    </button>
                </div>
            </form>
        </dialog>
    )
}

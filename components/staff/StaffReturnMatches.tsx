import { formatThaiDate } from '@/lib/formatThaiDate'
import type { StaffReturnLoan } from '@/lib/staff-return-lookup'

export default function StaffReturnMatches({
    loans, onSelect,
}: {
    loans: StaffReturnLoan[]
    onSelect: (loan: StaffReturnLoan) => void
}) {
    if (loans.length === 0) return null

    return (
        <section aria-label="รายการอุปกรณ์ที่พบ" className="rounded-xl border border-gray-200 bg-white p-4">
            <p className="mb-2 text-sm font-semibold text-gray-900">เลือกอุปกรณ์เพื่อระบุสภาพการคืน</p>
            <ul className="divide-y divide-gray-100">
                {loans.map(loan => (
                    <li key={loan.id}>
                        <button
                            type="button"
                            onClick={() => onSelect(loan)}
                            className="flex w-full flex-col rounded-md px-2 py-2 text-left text-sm hover:bg-emerald-50 focus-visible:outline-emerald-600"
                        >
                            <span className="font-medium text-gray-900">
                                {loan.equipment.equipment_number} · {loan.equipment.name}
                            </span>
                            <span className="text-xs text-gray-600">
                                {loan.profiles?.first_name} {loan.profiles?.last_name} · กำหนดคืน {formatThaiDate(loan.end_date)}
                            </span>
                        </button>
                    </li>
                ))}
            </ul>
        </section>
    )
}

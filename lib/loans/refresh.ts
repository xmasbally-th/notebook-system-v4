import { revalidatePath } from 'next/cache'

export function refreshLoans() {
    for (const path of ['/staff/loans', '/staff/returns', '/staff/dashboard', '/my-loans', '/admin/loans', '/admin']) {
        revalidatePath(path)
    }
}

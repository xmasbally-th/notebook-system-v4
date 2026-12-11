// Special Loans API Library
import { getSupabaseCredentials } from './supabase-helpers'

export interface SpecialLoan {
    id: string
    borrower_id: string | null
    borrower_name: string
    borrower_phone: string | null
    borrower_title: string | null
    borrower_department: string | null
    external_borrower_name: string | null
    external_borrower_org: string | null
    equipment_type_id: string | null
    equipment_type_name: string
    quantity: number
    equipment_ids: string[]
    equipment_numbers: string[]
    loan_date: string
    return_date: string
    purpose: string
    notes: string | null
    status: 'active' | 'returned' | 'cancelled'
    created_by: string
    returned_at: string | null
    returned_by: string | null
    created_at: string
    updated_at: string
    // Joined data
    borrower?: {
        first_name: string | null
        last_name: string | null
        email: string | null
        title: string | null
        department_id: string | null
    }
    equipment_type?: {
        name: string
        icon: string
    }
}

// Get user's access token for authenticated requests
async function getAccessToken(): Promise<string | null> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return null

    const { createBrowserClient } = await import('@supabase/ssr')
    const client = createBrowserClient(url, key)
    const { data: { session } } = await client.auth.getSession()
    return session?.access_token || null
}

/**
 * Get all special loan requests
 */
export async function getSpecialLoans(
    status?: 'active' | 'returned' | 'cancelled'
): Promise<SpecialLoan[]> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return []

    const accessToken = await getAccessToken()
    if (!accessToken) return []

    // 1. Fetch special loans (without joining profiles to avoid FK issue)
    let endpoint = `${url}/rest/v1/special_loan_requests?select=*&order=created_at.desc`
    if (status) {
        endpoint += `&status=eq.${status}`
    }

    try {
        const response = await fetch(endpoint, {
            headers: {
                'apikey': key,
                'Authorization': `Bearer ${accessToken}`
            }
        })

        if (!response.ok) return []
        const loans: SpecialLoan[] = await response.json()

        if (loans.length === 0) return []

        // 2. Fetch profiles manually
        const borrowerIds = Array.from(new Set(loans.flatMap(loan => loan.borrower_id ? [loan.borrower_id] : [])))

        let profileMap = new Map()
        let departmentMap = new Map()

        if (borrowerIds.length > 0) {
            const profileResponse = await fetch(
                `${url}/rest/v1/profiles?id=in.(${borrowerIds.join(',')})&select=id,first_name,last_name,email,title,department_id`,
                {
                    headers: {
                        'apikey': key,
                        'Authorization': `Bearer ${accessToken}`
                    }
                }
            )

            if (profileResponse.ok) {
                const profiles = await profileResponse.json()
                profiles.forEach((p: any) => profileMap.set(p.id, p))

                // Fetch department names
                const deptIds = Array.from(new Set(profiles.map((p: any) => p.department_id).filter(Boolean)))
                if (deptIds.length > 0) {
                    const deptResponse = await fetch(
                        `${url}/rest/v1/departments?id=in.(${deptIds.join(',')})&select=id,name`,
                        {
                            headers: {
                                'apikey': key,
                                'Authorization': `Bearer ${accessToken}`
                            }
                        }
                    )
                    if (deptResponse.ok) {
                        const depts = await deptResponse.json()
                        depts.forEach((d: any) => departmentMap.set(d.id, d.name))
                    }
                }
            }
        }

        // 3. Merge data
        return loans.map(loan => {
            const profile = profileMap.get(loan.borrower_id)
            const deptName = profile?.department_id ? departmentMap.get(profile.department_id) : null

            return {
                ...loan,
                equipment_ids: loan.equipment_ids ?? [],
                equipment_numbers: loan.equipment_numbers ?? [],
                borrower_title: profile?.title || null,
                borrower_department: deptName || loan.external_borrower_org || null,
                borrower: profile || {
                    first_name: null,
                    last_name: null,
                    email: null,
                    title: null,
                    department_id: null
                }
            }
        })
    } catch {
        return []
    }
}

/**
 * Get active special loans (for dashboard notice)
 */
export async function getActiveSpecialLoans(): Promise<SpecialLoan[]> {
    return getSpecialLoans('active')
}

/**
 * Check if equipment is blocked by special loan
 */
export async function checkSpecialLoanConflict(
    equipmentId: string,
    startDate: Date,
    endDate: Date
): Promise<boolean> {
    const { url, key } = getSupabaseCredentials()
    if (!url || !key) return false

    const accessToken = await getAccessToken()

    try {
        // Query active special loans that overlap with the date range
        const response = await fetch(
            `${url}/rest/v1/special_loan_requests?status=eq.active&loan_date=lte.${endDate.toISOString().split('T')[0]}&return_date=gte.${startDate.toISOString().split('T')[0]}&select=equipment_ids`,
            {
                headers: {
                    'apikey': key,
                    'Authorization': `Bearer ${accessToken || key}`
                }
            }
        )

        if (!response.ok) return false

        const loans: { equipment_ids: string[] }[] = await response.json()

        // Check if equipment is in any of the blocked lists
        for (const loan of loans) {
            if (loan.equipment_ids?.includes(equipmentId)) {
                return true // Conflict found
            }
        }

        return false
    } catch {
        return false
    }
}

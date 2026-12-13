import StaffPageHeader from '@/components/staff/StaffPageHeader'
import StaffDashboardClient from '@/components/staff/StaffDashboardClient'
import StaffDashboardSkeleton from '@/components/staff/StaffDashboardSkeleton'
import { getDashboardActivity } from '@/lib/data/dashboard-activity'
import { getRecentActivity, getEquipmentInventorySummary, getStaffActionQueues } from '@/lib/data/staff-dashboard'
import { Suspense } from 'react'

export const dynamic = 'force-dynamic'

// Create a component that fetches and renders the dashboard data
async function StaffDashboardData() {
    const [{ overdueLoans, ...stats }, recentActivity, inventorySummary, queues] = await Promise.all([
        getDashboardActivity(),
        getRecentActivity(),
        getEquipmentInventorySummary(),
        getStaffActionQueues(),
    ])
    
    return (
        <StaffDashboardClient
            stats={stats}
            recentActivity={recentActivity}
            inventorySummary={inventorySummary}
            actionQueues={{ ...queues, overdueLoans }}
        />
    )
}

export default async function StaffDashboard() {
    return (
        <div className="space-y-6">
            <StaffPageHeader
                title="Staff Command Center"
                subtitle="จุดบริการเคาน์เตอร์ด่วน จัดการคำขอ และภาพรวมสถานะอุปกรณ์"
            />
            <Suspense fallback={<StaffDashboardSkeleton />}>
                <StaffDashboardData />
            </Suspense>
        </div>
    )
}

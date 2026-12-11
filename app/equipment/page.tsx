import { Suspense } from 'react'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Header from '@/components/layout/Header'
import Footer from '@/components/layout/Footer'
import EquipmentListWithFilters from '@/components/equipment/EquipmentListWithFilters'
import EquipmentScanBanner from '@/components/equipment/EquipmentScanBanner'

export default async function EquipmentListPage() {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    // Redirect to login if not authenticated
    if (!user) {
        redirect('/login')
    }

    // Parallel fetch: profile check + equipment types
    const [profileResult, typesResult] = await Promise.all([
        (supabase as any).from('profiles').select('status').eq('id', user.id).single(),
        (supabase as any).from('equipment_types').select('id, name, icon').eq('is_active', true).order('name')
    ])

    if (!profileResult.data || profileResult.data.status !== 'approved') {
        redirect('/pending-approval')
    }

    const equipmentTypes = typesResult.data

    return (
        <div className="min-h-screen bg-gray-50 flex flex-col font-sans">
            <Header />

            <main className="flex-grow">
                {/* Page Header */}
                <div className="bg-gradient-to-r from-blue-600 to-blue-700 py-8 md:py-12">
                    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
                        <h1 className="text-2xl md:text-3xl font-bold text-white">
                            รายการอุปกรณ์
                        </h1>
                        <p className="mt-2 text-blue-100">
                            จองล่วงหน้าจากรายการอุปกรณ์ หรือสแกน QR บนเครื่องเพื่อขอยืมวันนี้ที่เคาน์เตอร์
                        </p>
                    </div>
                </div>

                {/* Equipment List with Filters */}
                <section className="py-6 md:py-10">
                    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-6">
                        {/* Quick Equipment QR Scan Banner */}
                        <EquipmentScanBanner />
                        <Suspense fallback={
                            <div className="space-y-4 animate-pulse">
                                <div className="h-12 bg-gray-200 rounded-xl" />
                                <div className="h-64 bg-gray-200 rounded-xl" />
                            </div>
                        }>
                            <EquipmentListWithFilters
                                equipmentTypes={equipmentTypes || []}
                            />
                        </Suspense>
                    </div>
                </section>
            </main>

            <Footer />
        </div>
    )
}

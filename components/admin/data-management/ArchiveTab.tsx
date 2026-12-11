'use client'

import { useState } from 'react'
import { Archive, AlertTriangle, PlayCircle, Loader2, CheckCircle2, Save } from 'lucide-react'
import { runAutoArchiveAction, type ArchiveResult } from '@/lib/data/dataArchive'
import { useProfile } from '@/hooks/useProfile'
import { useSystemConfig, useUpdateSystemConfig } from '@/hooks/useSystemConfig'

export default function ArchiveTab() {
    const { data: profile, isLoading } = useProfile()
    if (isLoading) return <p role="status" className="text-sm text-gray-500">กำลังตรวจสอบสิทธิ์…</p>
    if (profile?.role !== 'admin' || profile.status !== 'approved') {
        return <p role="alert" className="text-sm text-red-700">เฉพาะผู้ดูแลระบบที่ได้รับอนุมัติจึงจะใช้งาน Archive ได้</p>
    }
    return <ArchiveControls />
}

function ArchiveControls() {
    const { data: config, isFetching } = useSystemConfig()
    const updateMutation = useUpdateSystemConfig()
    const [enabledDraft, setEnabledDraft] = useState<boolean | null>(null)
    const [retentionDraft, setRetentionDraft] = useState<string | null>(null)

    const [isArchiving, setIsArchiving] = useState(false)
    const [archiveResult, setArchiveResult] = useState<ArchiveResult | null>(null)
    const [archiveError, setArchiveError] = useState<string | null>(null)

    const archiveEnabled = enabledDraft ?? config?.archive_enabled ?? false
    const retentionInput = retentionDraft ?? String(config?.archive_notifications_after_days ?? 90)
    const archiveNotifDays = Number(retentionInput)
    const validRetention = Number.isInteger(archiveNotifDays) && archiveNotifDays >= 30 && archiveNotifDays <= 3650
    const isDirty = enabledDraft !== null || retentionDraft !== null
    const lastArchivedAt = archiveResult?.archived_at ?? config?.last_archived_at
    const canRunArchive = Boolean(config) && !isFetching && !isDirty && validRetention && !isArchiving

    const handleSavePolicy = () => {
        if (!validRetention) return
        updateMutation.mutate({
            archive_enabled: archiveEnabled,
            archive_notifications_after_days: archiveNotifDays,
        }, {
            onSuccess: () => {
                setEnabledDraft(null)
                setRetentionDraft(null)
            }
        })
    }

    const handleRunArchive = async () => {
        if (!canRunArchive || !confirm('ยืนยันลบการแจ้งเตือนที่เก่ากว่าระยะเก็บรักษาที่บันทึกไว้? การกระทำนี้ไม่สามารถกู้คืนได้')) return
        setIsArchiving(true)
        setArchiveResult(null)
        setArchiveError(null)
        try {
            const result = await runAutoArchiveAction()
            setArchiveResult(result)
        } catch (error) {
            setArchiveError(error instanceof Error ? error.message : 'เกิดข้อผิดพลาด')
        } finally {
            setIsArchiving(false)
        }
    }

    return (
        <div className="space-y-6">
            {/* Warning */}
            <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex gap-3">
                <AlertTriangle className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
                <div className="text-sm text-red-700">
                    <p className="font-semibold mb-1">⚠️ Auto-Archive (Hard Delete)</p>
                    <p>ข้อมูลที่ถูก Archive จะ<strong>ถูกลบถาวร</strong> ไม่สามารถกู้คืนได้ — จำกัดเฉพาะการแจ้งเตือนเก่า</p>
                </div>
            </div>

            {/* Policy Settings */}
            <div className="bg-gray-50 rounded-xl p-4 space-y-4">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <Archive className="w-4 h-4 text-amber-600" />
                        <span className="text-sm font-semibold text-gray-800">ตั้งค่านโยบาย Retention</span>
                    </div>
                </div>

                {/* Toggle */}
                <div className="flex items-center justify-between p-3 bg-white rounded-lg border border-gray-200">
                    <div>
                        <p className="text-sm font-medium text-gray-800">เปิดใช้งาน Auto-Archive</p>
                        <p className="text-xs text-gray-500">บันทึกสถานะ policy นี้ไว้ใน system config</p>
                    </div>
                    <button
                        onClick={() => setEnabledDraft(!archiveEnabled)}
                        disabled={!config || updateMutation.isPending}
                        className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${archiveEnabled ? 'bg-amber-500' : 'bg-gray-300'}`}
                    >
                        <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${archiveEnabled ? 'translate-x-6' : 'translate-x-1'}`} />
                    </button>
                </div>

                {/* Retention Days */}
                <div className="grid sm:grid-cols-1 gap-3">
                    <div className="p-3 bg-white rounded-lg border border-gray-200">
                        <label className="block text-sm font-medium text-gray-700 mb-1">
                            การแจ้งเตือน (Notifications)
                        </label>
                        <p className="text-xs text-gray-400 mb-2">ลบ notification ทุกรายการที่เก่ากว่า</p>
                        <div className="flex items-center gap-2">
                            <input
                                type="number"
                                min={30}
                                max={3650}
                                value={retentionInput}
                                onChange={(e) => setRetentionDraft(e.target.value)}
                                disabled={!config || updateMutation.isPending}
                                className="w-20 px-2 py-1.5 border border-gray-200 rounded-lg text-center text-sm focus:ring-2 focus:ring-amber-500"
                            />
                            <span className="text-sm text-gray-600">วัน</span>
                            {validRetention && <span className="text-xs text-gray-400">(~{Math.round(archiveNotifDays / 30)} เดือน)</span>}
                        </div>
                        {!validRetention && <p className="mt-1 text-xs text-red-700">กรุณาระบุจำนวนเต็มระหว่าง 30 ถึง 3,650 วัน</p>}
                    </div>
                </div>

                {/* Save Policy Button */}
                {isDirty && (
                    <div className="flex justify-end">
                        <button
                            onClick={handleSavePolicy}
                            disabled={!validRetention || updateMutation.isPending}
                            className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors disabled:opacity-50"
                        >
                            {updateMutation.isPending ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                                <Save className="w-4 h-4" />
                            )}
                            บันทึกการตั้งค่า
                        </button>
                    </div>
                )}
                {updateMutation.error && <p role="alert" className="text-sm text-red-700">{updateMutation.error.message}</p>}
            </div>

            {/* What will be deleted */}
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-sm">
                <p className="font-medium text-amber-900 mb-2">สิ่งที่จะถูกลบเมื่อรัน Archive:</p>
                <ul className="space-y-1 text-amber-800">
                    <li>✅ การแจ้งเตือนที่เก่ากว่าเกณฑ์ที่บันทึกไว้</li>
                    <li className="text-amber-600">❌ ไม่ลบข้อมูลการยืม-คืน, อุปกรณ์, หรือผู้ใช้</li>
                </ul>
            </div>

            {/* Last archived */}
            {lastArchivedAt && (
                <p className="text-xs text-gray-400 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-green-500" />
                    Archive ล่าสุด: {new Date(lastArchivedAt).toLocaleString('th-TH')}
                </p>
            )}

            {/* Archive Result */}
            {archiveResult && (
                <div className="bg-green-50 border border-green-200 rounded-xl p-4 text-sm">
                    <div className="flex items-center gap-2 font-semibold text-green-800 mb-2">
                        <CheckCircle2 className="w-4 h-4" />
                        Archive เสร็จสมบูรณ์
                    </div>
                    <ul className="space-y-1 text-green-700">
                        <li>✅ ลบ Notification: <strong>{archiveResult.deleted_notifications}</strong> รายการ</li>
                    </ul>
                </div>
            )}

            {/* Archive Error */}
            {archiveError && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-sm text-red-700">
                    <p className="font-semibold">เกิดข้อผิดพลาด</p>
                    <p>{archiveError}</p>
                </div>
            )}

            {/* Run Archive Button */}
            <div className="flex gap-3 pt-4 border-t border-gray-200">
                <div className="flex-1 text-sm text-gray-500 flex items-center">
                    {isDirty ? 'บันทึกการตั้งค่าก่อนรัน Archive' : 'กดปุ่มเพื่อลบการแจ้งเตือนที่เก่ากว่าเกณฑ์ที่บันทึกไว้'}
                </div>
                <button
                    onClick={handleRunArchive}
                    disabled={!canRunArchive}
                    className="flex items-center gap-2 px-5 py-2.5 bg-red-600 text-white rounded-xl hover:bg-red-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed font-medium"
                >
                    {isArchiving ? (
                        <><Loader2 className="w-4 h-4 animate-spin" />กำลังลบ...</>
                    ) : (
                        <><PlayCircle className="w-4 h-4" />Run Archive Now</>
                    )}
                </button>
            </div>
        </div>
    )
}

'use client'

import React, { memo } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { Clock } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Database } from '@/supabase/types'
import { STATUS_CONFIG } from './equipment-status'

type Equipment = Database['public']['Tables']['equipment']['Row']

interface EquipmentTableRowProps {
    item: Equipment
    isUnavailable: boolean
    isRecent: boolean
}

function EquipmentTableRowComponent({
    item,
    isUnavailable,
    isRecent
}: EquipmentTableRowProps) {
    const images = Array.isArray(item.images) ? item.images : []
    const imageUrl = images.length > 0 ? (images[0] as string) : 'https://placehold.co/100x100?text=No+Image'
    const statusConfig = STATUS_CONFIG[item.status as keyof typeof STATUS_CONFIG] || STATUS_CONFIG.ready
    const StatusIcon = statusConfig.icon

    return (
        <tr className="hover:bg-gray-50 transition-colors">
            <td className="px-6 py-4">
                <div className="flex items-center gap-3">
                    <div className="h-12 w-12 flex-shrink-0 rounded-lg overflow-hidden bg-gray-100 relative">
                        <Image
                            src={imageUrl}
                            alt={item.name}
                            fill
                            sizes="48px"
                            className="object-cover"
                        />
                    </div>
                    <div className="flex items-center gap-2">
                        <Link href={`/equipment/${item.id}`} className="text-sm font-medium text-gray-900 hover:text-blue-600">
                            {item.name}
                        </Link>
                        {isRecent && (
                            <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700">
                                <Clock className="w-3 h-3" />
                                ยืมล่าสุด
                            </span>
                        )}
                    </div>
                </div>
            </td>
            <td className="px-6 py-4">
                <span className="text-sm text-gray-900 font-mono">{item.equipment_number}</span>
            </td>
            <td className="px-6 py-4">
                <div className="text-sm text-gray-900">{item.brand || '-'}</div>
                <div className="text-xs text-gray-500">{item.model || ''}</div>
            </td>
            <td className="px-6 py-4">
                <span className={cn(
                    "inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-full",
                    statusConfig.color
                )}>
                    <StatusIcon className="w-3 h-3" />
                    {statusConfig.label}
                </span>
            </td>
            <td className="px-6 py-4 text-center">
                <Link
                    href={`/equipment/${item.id}`}
                    className={cn(
                        "inline-flex px-3 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap transition-colors",
                        isUnavailable ? "bg-gray-100 text-gray-700 hover:bg-gray-200" : "bg-blue-600 text-white hover:bg-blue-700"
                    )}
                >
                    {isUnavailable ? 'ดูรายละเอียด' : 'จองล่วงหน้า'}
                </Link>
            </td>
        </tr>
    )
}

export const EquipmentTableRow = memo(EquipmentTableRowComponent)
export default EquipmentTableRow

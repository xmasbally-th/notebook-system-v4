'use client'

import React, { memo } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { Clock } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Database } from '@/supabase/types'
import { STATUS_CONFIG } from './equipment-status'

type Equipment = Database['public']['Tables']['equipment']['Row']

interface EquipmentGridCardProps {
    item: Equipment
    isUnavailable: boolean
    isRecent: boolean
}

function EquipmentGridCardComponent({
    item,
    isUnavailable,
    isRecent
}: EquipmentGridCardProps) {
    const images = Array.isArray(item.images) ? item.images : []
    const imageUrl = images.length > 0 ? (images[0] as string) : 'https://placehold.co/100x100?text=No+Image'
    const statusConfig = STATUS_CONFIG[item.status as keyof typeof STATUS_CONFIG] || STATUS_CONFIG.ready
    const StatusIcon = statusConfig.icon

    return (
        <div className="bg-white rounded-xl p-4 border border-gray-200 shadow-sm hover:shadow transition-shadow">
            <div className="flex items-start gap-3">
                <div className="h-16 w-16 flex-shrink-0 rounded-lg overflow-hidden bg-gray-100 relative">
                    <Image
                        src={imageUrl}
                        alt={item.name}
                        fill
                        sizes="64px"
                        className="object-cover"
                    />
                </div>
                <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                            <div className="flex items-center gap-2">
                                <Link
                                    href={`/equipment/${item.id}`}
                                    className="font-medium text-gray-900 truncate hover:text-blue-600 text-sm"
                                >
                                    {item.name}
                                </Link>
                                {isRecent && (
                                    <Clock className="w-4 h-4 text-blue-600 flex-shrink-0" />
                                )}
                            </div>
                            <p className="text-xs text-gray-500 font-mono">{item.equipment_number}</p>
                        </div>
                        <span className={cn(
                            "flex-shrink-0 inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full",
                            statusConfig.color
                        )}>
                            <StatusIcon className="w-3 h-3" />
                        </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
                        {(item.brand || item.model) && (
                            <span>{item.brand} {item.model}</span>
                        )}
                    </div>
                    <Link
                        href={`/equipment/${item.id}`}
                        className={cn(
                            "mt-3 flex items-center justify-center px-3 py-2 rounded-lg text-sm font-medium transition-colors",
                            isUnavailable ? "bg-gray-100 text-gray-700 hover:bg-gray-200" : "bg-blue-600 text-white hover:bg-blue-700"
                        )}
                    >
                        {isUnavailable ? 'ดูรายละเอียด' : 'จองล่วงหน้า'}
                    </Link>
                </div>
            </div>
        </div>
    )
}

export const EquipmentGridCard = memo(EquipmentGridCardComponent)
export default EquipmentGridCard

export function formatRecordedReturnCondition(condition: string | null): string {
    switch (condition) {
        case 'good': return 'สภาพดี'
        case 'damaged': return 'ชำรุด'
        case 'missing_parts': return 'ขาดชิ้นส่วน'
        case 'lost': return 'สูญหาย'
        default: return 'ไม่ระบุสภาพ'
    }
}

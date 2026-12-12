/** Origin for notification links. QR redirects must stay relative to the scanning host. */
export function getAppUrl() {
    const url = process.env.NEXT_PUBLIC_APP_URL
        || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')
    return url.replace(/\/+$/, '')
}

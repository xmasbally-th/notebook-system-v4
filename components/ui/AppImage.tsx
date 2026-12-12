import Image, { type ImageProps } from 'next/image'

// Uploaded previews and logos outside the configured image hosts must render directly.
function canOptimize(src: ImageProps['src']) {
    if (typeof src !== 'string') return true
    if (src.startsWith('/')) return !src.startsWith('//')
    if (!src.startsWith('https://')) return false
    let url: URL
    try { url = new URL(src) } catch { return false }
    return url.protocol === 'https:' && (
        url.hostname === 'lh3.googleusercontent.com' ||
        (url.origin === process.env.NEXT_PUBLIC_SUPABASE_URL && url.pathname.startsWith('/storage/v1/object/public/'))
    )
}

export default function AppImage({ src, alt, ...props }: ImageProps) {
    return <Image src={src} alt={alt} unoptimized={!canOptimize(src)} {...props} />
}

// Check only presence and separation. Never print the values.
const required = [
    'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
    'NEXT_PUBLIC_TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'CRON_SECRET', 'NOTIFICATION_OUTBOX_SECRET',
]
const missing = required.filter(key => !process.env[key]?.trim())
const jobs = ['CRON_SECRET', 'NOTIFICATION_OUTBOX_SECRET']
const weak = jobs.filter(key => process.env[key]?.trim() && process.env[key].trim().length < 32)
const shared = required.filter(key => process.env[key] && required.some(other =>
    other !== key && process.env[other]?.trim() === process.env[key].trim()))
if (missing.length) console.error('Missing variables', missing.join(', '))
if (weak.length) console.error('Use independent job secrets of at least 32 characters', weak.join(', '))
if (shared.length) console.error('Repeated credentials', shared.join(', '))
if (missing.length || weak.length || shared.length) process.exitCode = 1
else console.log('Environment shape OK. Verify rotation and provider access separately.')

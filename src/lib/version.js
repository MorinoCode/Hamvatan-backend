import { readFileSync } from 'node:fs'

// نسخه محصول از تنها منبع package.json بک‌اند خوانده می‌شود تا در health API
// همان چیزی برگردد که `npm run check:version` تأیید می‌کند.
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

// package.json بک‌اند همیشه نسخه دارد؛ fallback ساختگی لازم نیست.
export const APP_VERSION = String(pkg.version)

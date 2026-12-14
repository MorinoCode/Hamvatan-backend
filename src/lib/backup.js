// ابزارهای خالص پشتیبان‌گیری: نام‌گذاری، هش، رمزنگاری و سیاست نگهداشت.
// اسکریپت‌های backup/restore-drill از همین‌جا استفاده می‌کنند و تست واحد
// می‌تواند بدون PostgreSQL آن‌ها را بسنجد.

import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'

export const BACKUP_PREFIX = 'tillsamans-'
export const MIN_PASSPHRASE_LENGTH = 16

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** `tillsamans-<db>-20261118T120000Z` — قابل مرتب‌سازی و بدون کاراکتر خطرناک. */
export function backupBaseName(databaseName, date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  const slug =
    String(databaseName ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'database'
  return `${BACKUP_PREFIX}${slug}-${stamp}`
}

export function encryptBuffer(buffer, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`عبارت عبور پشتیبان باید حداقل ${MIN_PASSPHRASE_LENGTH} کاراکتر باشد`)
  }

  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(passphrase, salt, 32)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(buffer), cipher.final()])

  return {
    data,
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  }
}

export function decryptBuffer(encrypted, passphrase) {
  if (!encrypted || encrypted.cipher !== 'aes-256-gcm') {
    throw new Error('فایل پشتیبان با الگوریتم پشتیبانی‌شده رمز نشده است')
  }
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`عبارت عبور پشتیبان باید حداقل ${MIN_PASSPHRASE_LENGTH} کاراکتر باشد`)
  }

  const key = scryptSync(passphrase, Buffer.from(encrypted.salt, 'base64'), 32)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'))
  // اگر فایل دست‌کاری شده باشد، final() خطای authentication می‌دهد.
  return Buffer.concat([decipher.update(encrypted.data), decipher.final()])
}

/**
 * از فهرست فایل‌های پشتیبان، نام‌های پایه‌ای را برمی‌گرداند که باید حذف شوند:
 * قدیمی‌تر از retentionDays، به‌جز minKeep نسخه‌ی آخر.
 * ورودی: [{ base, mtimeMs }]
 */
export function selectExpiredBackups(entries, { retentionDays, minKeep = 3, now = Date.now() } = {}) {
  if (!Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new Error('retentionDays باید عدد نامنفی باشد')
  }
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000
  const newestFirst = [...entries].sort((a, b) => b.mtimeMs - a.mtimeMs)

  return newestFirst
    .slice(Math.max(0, minKeep))
    .filter((entry) => entry.mtimeMs < cutoff)
    .map((entry) => entry.base)
}

/**
 * env اتصال pg_dump/pg_restore را از URL می‌سازد تا رمز عبور در argv
 * (قابل دیدن با ps برای کاربران دیگر) قرار نگیرد.
 */
export function postgresEnv(databaseUrl, baseEnv = process.env) {
  const url = new URL(databaseUrl)
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''))
  const env = { ...baseEnv, PGDATABASE: database }

  if (url.hostname) env.PGHOST = decodeURIComponent(url.hostname)
  if (url.port) env.PGPORT = url.port
  if (url.username) env.PGUSER = decodeURIComponent(url.username)
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password)

  const sslmode = url.searchParams.get('sslmode')
  if (sslmode) env.PGSSLMODE = sslmode

  return env
}

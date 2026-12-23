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
  if (typeof encrypted.salt !== 'string' || typeof encrypted.iv !== 'string' || typeof encrypted.tag !== 'string') {
    throw new Error('متادیتای رمزنگاری فایل پشتیبان ناقص است')
  }

  const salt = Buffer.from(encrypted.salt, 'base64')
  const iv = Buffer.from(encrypted.iv, 'base64')
  const tag = Buffer.from(encrypted.tag, 'base64')
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
    throw new Error('طول salt، IV یا tag رمزنگاری معتبر نیست')
  }

  const key = scryptSync(passphrase, salt, 32)
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  decipher.setAuthTag(tag)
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
const SAFE_CHILD_ENV_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL']

export function postgresEnv(databaseUrl, baseEnv = process.env) {
  const url = new URL(databaseUrl)
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''))
  const env = { PGDATABASE: database }

  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (baseEnv?.[key] !== undefined) env[key] = baseEnv[key]
  }

  const host = url.hostname ? decodeURIComponent(url.hostname) : ''
  if (host) env.PGHOST = host
  if (url.port) env.PGPORT = url.port
  if (url.username) env.PGUSER = decodeURIComponent(url.username)
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password)

  const sslmode = url.searchParams.get('sslmode')
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1'
  if (sslmode) {
    env.PGSSLMODE = sslmode
  } else if (host && !isLoopback) {
    env.PGSSLMODE = 'verify-full'
  }

  const sslrootcert = url.searchParams.get('sslrootcert')
  if (sslrootcert) env.PGSSLROOTCERT = sslrootcert
  const sslcert = url.searchParams.get('sslcert')
  if (sslcert) env.PGSSLCERT = sslcert
  const sslkey = url.searchParams.get('sslkey')
  if (sslkey) env.PGSSLKEY = sslkey
  const sslcrl = url.searchParams.get('sslcrl')
  if (sslcrl) env.PGSSLCRL = sslcrl
  const channelBinding = url.searchParams.get('channel_binding')
  if (channelBinding) env.PGCHANNELBINDING = channelBinding

  return env
}

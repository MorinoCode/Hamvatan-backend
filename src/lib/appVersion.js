import { query } from '../db/pool.js'
import { HttpError } from './httpError.js'

export const APP_PLATFORMS = ['ios', 'android']
export const SEMVER_PATTERN = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/

const CACHE_TTL_MS = 15_000

const DEFAULT_CONFIGS = {
  ios: {
    platform: 'ios',
    minSupportedVersion: '0.1.0',
    latestVersion: '0.1.0',
    storeUrl: null,
    updateMessage: null,
    maintenance: false,
    maintenanceMessage: null,
    updatedAt: null,
  },
  android: {
    platform: 'android',
    minSupportedVersion: '0.1.0',
    latestVersion: '0.1.0',
    storeUrl: null,
    updateMessage: null,
    maintenance: false,
    maintenanceMessage: null,
    updatedAt: null,
  },
}

let cachedByPlatform = null
let cachedAt = 0

export function parseSemver(raw) {
  const value = String(raw ?? '').trim()
  if (!SEMVER_PATTERN.test(value)) return null
  const [major, minor, patch] = value.split('.').map(Number)
  return [major, minor, patch]
}

/** مقایسهٔ دو نسخهٔ X.Y.Z؛ اگر نامعتبر باشند null برمی‌گرداند. */
export function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) return null
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) return -1
    if (a[i] > b[i]) return 1
  }
  return 0
}

export function isValidStoreUrl(url) {
  if (!url) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && url.length <= 500
  } catch {
    return false
  }
}

function rowToAppConfig(row) {
  return {
    platform: row.platform,
    minSupportedVersion: row.min_supported_version,
    latestVersion: row.latest_version,
    storeUrl: row.store_url ?? null,
    updateMessage: row.update_message ?? null,
    maintenance: Boolean(row.maintenance),
    maintenanceMessage: row.maintenance_message ?? null,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : (row.updated_at ?? null),
  }
}

export function invalidateAppConfigCache() {
  cachedByPlatform = null
  cachedAt = 0
}

export async function loadAllAppConfigs({ bypassCache = false } = {}) {
  const now = Date.now()
  if (!bypassCache && cachedByPlatform && now - cachedAt < CACHE_TTL_MS) {
    return cachedByPlatform
  }

  const { rows } = await query(
    `SELECT platform, min_supported_version, latest_version, store_url,
            update_message, maintenance, maintenance_message, updated_at
       FROM app_config
      ORDER BY platform`,
  )

  const map = {
    ios: { ...DEFAULT_CONFIGS.ios },
    android: { ...DEFAULT_CONFIGS.android },
  }
  for (const row of rows) {
    if (row.platform === 'ios' || row.platform === 'android') {
      map[row.platform] = rowToAppConfig(row)
    }
  }
  cachedByPlatform = map
  cachedAt = now
  return map
}

export async function getAppConfig(platform, options) {
  const map = await loadAllAppConfigs(options)
  return map[platform] ?? null
}

export function evaluateAppVersion(config, clientVersion, { requireVersion = false } = {}) {
  if (config.maintenance) return 'maintenance'
  if (!clientVersion) {
    if (requireVersion) {
      const minRaised = compareSemver(config.minSupportedVersion, '0.1.0')
      if (minRaised === null || minRaised > 0) return 'force'
    }
    return 'ok'
  }

  const cmpMin = compareSemver(clientVersion, config.minSupportedVersion)
  // نسخهٔ غیرقابل‌تجزیه (غیر-semver) نباید در برابر حداقل نسخهٔ تعیین‌شده بای‌پس شود.
  if (cmpMin === null) return 'force'
  if (cmpMin < 0) return 'force'

  const cmpLatest = compareSemver(clientVersion, config.latestVersion)
  if (cmpLatest !== null && cmpLatest < 0) return 'soft'

  return 'ok'
}

export async function updateAppConfig(platform, patch, adminUserId = null) {
  if (!APP_PLATFORMS.includes(platform)) {
    throw new HttpError(404, 'پلتفرم نامعتبر است', { code: 'not_found' })
  }

  const current = await getAppConfig(platform, { bypassCache: true })
  const minSupportedVersion = patch.minSupportedVersion ?? current.minSupportedVersion
  const latestVersion = patch.latestVersion ?? current.latestVersion

  const minVsLatest = compareSemver(minSupportedVersion, latestVersion)
  if (minVsLatest === null || minVsLatest > 0) {
    throw new HttpError(422, 'حداقل نسخهٔ پشتیبانی‌شده نمی‌تواند بالاتر از آخرین نسخه باشد', {
      code: 'invalid_version_range',
      fields: { minSupportedVersion: 'باید کوچک‌تر یا مساوی آخرین نسخه باشد' },
    })
  }

  const storeUrl = patch.storeUrl === undefined ? current.storeUrl : (patch.storeUrl || null)
  if (!isValidStoreUrl(storeUrl)) {
    throw new HttpError(422, 'نشانی فروشگاه باید با https:// شروع شود', {
      code: 'invalid_store_url',
      fields: { storeUrl: 'نشانی معتبر HTTPS وارد کنید' },
    })
  }

  const updateMessage =
    patch.updateMessage === undefined ? current.updateMessage : (patch.updateMessage || null)
  const maintenance = patch.maintenance === undefined ? current.maintenance : Boolean(patch.maintenance)
  const maintenanceMessage =
    patch.maintenanceMessage === undefined
      ? current.maintenanceMessage
      : (patch.maintenanceMessage || null)

  const { rows } = await query(
    `INSERT INTO app_config (
       platform, min_supported_version, latest_version, store_url,
       update_message, maintenance, maintenance_message, updated_at, updated_by
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)
     ON CONFLICT (platform) DO UPDATE
        SET min_supported_version = EXCLUDED.min_supported_version,
            latest_version = EXCLUDED.latest_version,
            store_url = EXCLUDED.store_url,
            update_message = EXCLUDED.update_message,
            maintenance = EXCLUDED.maintenance,
            maintenance_message = EXCLUDED.maintenance_message,
            updated_at = now(),
            updated_by = EXCLUDED.updated_by
     RETURNING platform, min_supported_version, latest_version, store_url,
               update_message, maintenance, maintenance_message, updated_at`,
    [
      platform,
      minSupportedVersion,
      latestVersion,
      storeUrl,
      updateMessage,
      maintenance,
      maintenanceMessage,
      adminUserId,
    ],
  )

  invalidateAppConfigCache()
  return rowToAppConfig(rows[0])
}

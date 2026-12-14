import { query } from '../db/pool.js'
import { normalizeIp } from './session.js'

// ثبت تغییرات مدیریتی در یک جدول مستقل. client اختیاری است تا فراخوانی داخل
// تراکنش همان تغییر باشد؛ در غیر این صورت از pool استفاده می‌شود.
export async function recordAudit({
  client = null,
  request,
  action,
  entityType,
  entityId,
  before = null,
  after = null,
}) {
  const exec = client ? client.query.bind(client) : null
  const sql = `INSERT INTO admin_audit_log
      (actor_user_id, action, entity_type, entity_id, before_data, after_data, ip_address, user_agent)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)`
  const params = [
    request?.authUser?.id ?? null,
    action,
    entityType,
    entityId === null || entityId === undefined ? null : String(entityId),
    before ? JSON.stringify(before) : null,
    after ? JSON.stringify(after) : null,
    normalizeIp(request?.ip),
    request?.headers?.['user-agent'] ? String(request.headers['user-agent']).slice(0, 300) : null,
  ]

  if (exec) {
    await exec(sql, params)
    return
  }

  await query(sql, params)
}

/**
 * بررسی زنجیره‌ی hash audit: هر مقدار جز ۰ یعنی ردیفی عوض/حذف/جابه‌جا شده است.
 * `runQuery` قابل تعویض است تا بررسی بدون DB واقعی تست شود.
 */
export async function verifyAuditChain({ runQuery = query } = {}) {
  // تابع SQL همیشه یک ردیف عددی برمی‌گرداند.
  const { rows } = await runQuery('SELECT audit_chain_broken_count() AS broken')
  return { broken: Number(rows[0].broken) }
}

import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { requireStepUp } from '../../lib/authGuard.js'
import { recordAudit } from '../../lib/audit.js'
import { parseBody } from '../../lib/queryParams.js'
import { toAdminCampaign } from '../../lib/serialize.js'
import { isoDate, optionalText, parseId, unprocessable, versionField } from './shared.js'

const campaignDuplicateSchema = z.object({
  name: optionalText(160),
  startsAt: isoDate.optional(),
  endsAt: isoDate.optional(),
})

const campaignExtendSchema = z.object({
  days: z.coerce.number().int().min(1).max(365),
  version: versionField,
})

export function registerAdminCampaignActionRoutes(app) {
  app.post('/campaigns/:id/duplicate', async (request, reply) => {
    const id = parseId(request.params.id)
    const data = parseBody(campaignDuplicateSchema, request.body ?? {})
    const newId = await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_campaigns WHERE id = $1', [id])
      const source = rows[0]
      if (!source) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })

      const startsAt = data.startsAt ?? new Date()
      const endsAt = data.endsAt ?? new Date(new Date(startsAt).getTime() + 30 * 86_400_000)
      if (Date.parse(endsAt) <= Date.parse(startsAt)) {
        throw unprocessable({ endsAt: 'پایان کمپین باید بعد از شروع آن باشد' })
      }
      const name = (data.name || `${source.name} (کپی)`).slice(0, 160)
      const { rows: created } = await client.query(
        `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at, budget_total)
         VALUES ($1, $2, 'draft', $3, $4, $5) RETURNING id`,
        [source.advertiser_id, name, startsAt, endsAt, source.budget_total],
      )
      const campaignId = created[0].id

      const { rows: creatives } = await client.query(
        'SELECT * FROM ad_creatives WHERE campaign_id = $1 AND deleted_at IS NULL ORDER BY id',
        [id],
      )
      for (const creative of creatives) {
        const { rows: copyRows } = await client.query(
          `INSERT INTO ad_creatives
             (campaign_id, type, title, description, sponsor, image_url, image_width,
              image_height, target_url, cta_label, priority, is_active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false)
           RETURNING id`,
          [
            campaignId,
            creative.type,
            creative.title,
            creative.description,
            creative.sponsor,
            creative.image_url,
            creative.image_width,
            creative.image_height,
            creative.target_url,
            creative.cta_label,
            creative.priority,
          ],
        )
        await client.query(
          `INSERT INTO ad_creative_placements (creative_id, placement_id)
           SELECT $1, placement_id FROM ad_creative_placements WHERE creative_id = $2`,
          [copyRows[0].id, creative.id],
        )
      }
      await recordAudit({
        client,
        request,
        action: 'campaign.duplicate',
        entityType: 'campaign',
        entityId: campaignId,
        before: { sourceId: String(id) },
        after: { name, startsAt, endsAt },
      })
      return campaignId
    })

    const { rows } = await query(
      `SELECT cp.*, a.name AS advertiser_name,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.deleted_at IS NULL) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.is_active AND cr.deleted_at IS NULL) AS active_creative_count
         FROM ad_campaigns cp JOIN advertisers a ON a.id = cp.advertiser_id WHERE cp.id = $1`,
      [newId],
    )
    return reply.code(201).send(toAdminCampaign(rows[0]))
  })

  app.post('/campaigns/:id/extend', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(campaignExtendSchema, request.body ?? {})
    const before = await query('SELECT * FROM ad_campaigns WHERE id = $1', [id])
    if (!before.rows[0]) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })
    if (Number(data.version) !== Number(before.rows[0].version)) {
      throw new HttpError(409, 'این کمپین هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    const { rows } = await query(
      `UPDATE ad_campaigns
          SET ends_at = ends_at + ($2::int * interval '1 day'),
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $3
        RETURNING id, advertiser_id, name, status, starts_at, ends_at, budget_total, version,
                  created_at, updated_at`,
      [id, data.days, data.version],
    )
    if (!rows[0]) {
      throw new HttpError(409, 'این کمپین هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    await recordAudit({
      request,
      action: 'campaign.extend',
      entityType: 'campaign',
      entityId: id,
      before: before.rows[0],
      after: rows[0],
    })
    const { rows: detailedRows } = await query(
      `SELECT cp.*, a.name AS advertiser_name,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.deleted_at IS NULL) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.is_active AND cr.deleted_at IS NULL) AS active_creative_count
         FROM ad_campaigns cp JOIN advertisers a ON a.id = cp.advertiser_id WHERE cp.id = $1`,
      [id],
    )
    return toAdminCampaign(detailedRows[0])
  })

  app.post(
    '/campaigns/:id/report-link',
    {
      preHandler: requireStepUp(),
      config: { rateLimit: { max: 20, timeWindow: '10 minutes' } },
    },
    async (request, reply) => {
      const id = parseId(request.params.id)
      const { days } = parseBody(
        z.object({ days: z.coerce.number().int().min(1).max(366).default(30) }),
        request.body ?? {},
      )
      const { rows } = await query('SELECT id FROM ad_campaigns WHERE id = $1', [id])
      if (!rows[0]) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })

      const token = randomBytes(24).toString('hex')
      const tokenHash = createHash('sha256').update(token).digest('hex')
      const { rows: linkRows } = await query(
        `INSERT INTO ad_report_links (token_hash, campaign_id, days, expires_at, created_by)
         VALUES ($1, $2, $3, now() + interval '30 days', $4)
         RETURNING id, expires_at`,
        [tokenHash, id, days, request.authUser.id],
      )
      await recordAudit({
        request,
        action: 'campaign.report_link',
        entityType: 'campaign',
        entityId: id,
        after: { linkId: String(linkRows[0].id), days, expiresAt: linkRows[0].expires_at },
      })

      return reply.code(201).send({
        id: String(linkRows[0].id),
        token,
        path: `/api/ad-reports/${token}`,
        days,
        expiresAt: linkRows[0].expires_at,
      })
    },
  )

  app.delete(
    '/campaigns/report-links/:id',
    {
      preHandler: requireStepUp(),
      config: { rateLimit: { max: 20, timeWindow: '10 minutes' } },
    },
    async (request) => {
      const id = parseId(request.params.id)
      const { rows } = await query(
        `UPDATE ad_report_links
            SET revoked_at = COALESCE(revoked_at, now())
          WHERE id = $1
          RETURNING id, campaign_id, revoked_at`,
        [id],
      )
      if (!rows[0]) throw new HttpError(404, 'این لینک گزارش پیدا نشد', { code: 'not_found' })
      await recordAudit({
        request,
        action: 'campaign.report_link_revoke',
        entityType: 'campaign',
        entityId: String(rows[0].campaign_id),
        after: { linkId: id, revokedAt: rows[0].revoked_at },
      })
      return { ok: true, id, revokedAt: rows[0].revoked_at }
    },
  )
}

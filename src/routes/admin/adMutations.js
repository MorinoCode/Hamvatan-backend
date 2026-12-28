import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { parseBody } from '../../lib/queryParams.js'
import { assertCreativeConsistent } from '../../lib/adCreative.js'
import { assertCreativeImageFits, loadPlacementImageRules } from '../../lib/placementImageRules.js'
import { placementFormatError } from '../../lib/placements.js'
import {
  creativePatchSchema,
  creativeSchema,
  dbCreativeValues,
  insertPlacements,
  loadAd,
  parseId,
  placementAvailability,
  resolvePlacementIds,
  unprocessable,
} from './shared.js'

export function registerAdminAdMutationRoutes(app) {
  app.post('/ads', async (request, reply) => {
    const data = parseBody(creativeSchema, request.body)
    assertCreativeConsistent(data)

    const created = await withTransaction(async (client) => {
      let campaignId = data.campaignId ?? null
      let startsAt
      let endsAt

      if (campaignId) {
        const campaign = await client.query(
          'SELECT id, starts_at, ends_at FROM ad_campaigns WHERE id = $1',
          [campaignId],
        )
        if (!campaign.rows[0]) throw unprocessable({ campaignId: 'کمپین انتخاب‌شده وجود ندارد' })
        startsAt = campaign.rows[0].starts_at
        endsAt = campaign.rows[0].ends_at
      } else {
        const trimmedCustomer = data.advertiserName
        const { rows: existingAdvertiser } = await client.query(
          'SELECT id FROM advertisers WHERE lower(btrim(name)) = lower(btrim($1)) ORDER BY id LIMIT 1',
          [trimmedCustomer],
        )
        const advertiserId =
          existingAdvertiser[0]?.id ??
          (
            await client.query('INSERT INTO advertisers (name) VALUES ($1) RETURNING id', [
              trimmedCustomer,
            ])
          ).rows[0].id

        const campaignName = (data.title || trimmedCustomer).slice(0, 160)
        const { rows: campaignRows } = await client.query(
          `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
           VALUES ($1, $2, 'active', $3, $4)
           RETURNING id, starts_at, ends_at`,
          [advertiserId, campaignName, data.startsAt, data.endsAt],
        )
        campaignId = String(campaignRows[0].id)
        startsAt = campaignRows[0].starts_at
        endsAt = campaignRows[0].ends_at
      }

      const placements = await resolvePlacementIds(client, data.placementCodes)
      const formatError = placementFormatError(placements, data.type)
      if (formatError) throw unprocessable({ placementCodes: formatError })

      const imageRules = await loadPlacementImageRules(
        client,
        placements.map((placement) => placement.id),
      )
      assertCreativeImageFits(placements, imageRules, data.type, data)

      const availability = await placementAvailability(client, placements, startsAt, endsAt)
      const full = data.isActive ? availability.filter((placement) => placement.full) : []
      if (full.length && !data.queue) {
        const labels = full.map((placement) => `«${placement.label_fa}»`).join('، ')
        throw new HttpError(
          409,
          `ظرفیت ${labels} در این بازه پر است. جایگاه دیگری انتخاب کنید، بازه را عوض کنید یا تبلیغ را به صف انتظار بسپارید.`,
          {
            code: 'placement_full',
            fields: { placementCodes: 'ظرفیت این جایگاه در این بازه پر است' },
          },
        )
      }
      const available = availability.filter((placement) => !full.includes(placement))
      const queued = availability.filter((placement) => full.includes(placement))

      const values = dbCreativeValues(data)

      const { rows } = await client.query(
        `INSERT INTO ad_creatives
           (campaign_id, type, title, description, sponsor,
            image_url, image_width, image_height, target_url, cta_label, priority, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id`,
        [
          campaignId,
          values.type,
          values.title,
          values.description,
          values.sponsor,
          values.imageUrl,
          values.imageWidth,
          values.imageHeight,
          values.targetUrl,
          values.ctaLabel,
          data.priority,
          data.isActive,
        ],
      )

      if (available.length) await insertPlacements(client, rows[0].id, available)
      for (const placement of queued) {
        await client.query(
          `INSERT INTO ad_placement_waitlist (creative_id, placement_id, campaign_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (creative_id, placement_id) DO NOTHING`,
          [rows[0].id, placement.id, campaignId],
        )
      }
      await recordAudit({
        client,
        request,
        action: 'ad.create',
        entityType: 'ad',
        entityId: rows[0].id,
        after: {
          ...data,
          campaignId,
          queuedPlacements: queued.map((placement) => placement.code),
        },
      })
      return rows[0].id
    })

    return reply.code(201).send(await loadAd(created))
  })

  app.patch('/ads/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadAd(id)
    if (current.deletedAt) {
      throw new HttpError(409, 'این آگهی آرشیو شده است؛ اول آن را بازیابی کنید', { code: 'ad_archived' })
    }
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(creativePatchSchema, raw)
    if (Number(patch.version) !== Number(current.version)) {
      throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
        fields: { version: 'نسخه آگهی قدیمی است' },
      })
    }

    const nextStartsAt = has('startsAt') && patch.startsAt ? patch.startsAt : current.campaign.startsAt
    const nextEndsAt = has('endsAt') && patch.endsAt ? patch.endsAt : current.campaign.endsAt
    if ((has('startsAt') || has('endsAt')) && new Date(nextEndsAt) <= new Date(nextStartsAt)) {
      throw unprocessable({ endsAt: 'تاریخ پایان باید بعد از تاریخ شروع باشد' })
    }

    const merged = {
      type: has('type') ? patch.type : current.type,
      title: has('title') ? patch.title : current.title || null,
      description: has('description') ? patch.description : current.description || null,
      sponsor: has('sponsor') ? patch.sponsor : current.sponsor || null,
      imageUrl: has('imageUrl') ? patch.imageUrl : current.imageUrl || null,
      imageWidth: has('imageWidth') ? patch.imageWidth : current.imageWidth || null,
      imageHeight: has('imageHeight') ? patch.imageHeight : current.imageHeight || null,
      targetUrl: has('targetUrl') ? patch.targetUrl : current.targetUrl,
      ctaLabel: has('ctaLabel') ? patch.ctaLabel : current.ctaLabel || null,
      priority: has('priority') ? patch.priority : current.priority,
      isActive: has('isActive') ? patch.isActive : current.isActive,
      placementCodes: has('placementCodes') ? patch.placementCodes : current.placements,
    }

    assertCreativeConsistent(merged)
    const values = dbCreativeValues(merged)

    const touchesImage = ['type', 'imageUrl', 'imageWidth', 'imageHeight', 'placementCodes'].some(
      has,
    )

    await withTransaction(async (client) => {
      const placements = await resolvePlacementIds(client, merged.placementCodes)
      const formatError = placementFormatError(placements, merged.type)
      if (formatError) throw unprocessable({ placementCodes: formatError })

      if (touchesImage) {
        const imageRules = await loadPlacementImageRules(
          client,
          placements.map((placement) => placement.id),
        )
        assertCreativeImageFits(placements, imageRules, merged.type, merged)
      }

      let targetAdvertiserId = current.advertiser.id
      if (has('advertiserName') && patch.advertiserName && patch.advertiserName !== current.advertiser.name) {
        const { rows: existingAdv } = await client.query(
          'SELECT id FROM advertisers WHERE lower(btrim(name)) = lower(btrim($1)) AND id <> $2 ORDER BY id LIMIT 1',
          [patch.advertiserName, current.advertiser.id],
        )
        if (existingAdv[0]) {
          targetAdvertiserId = String(existingAdv[0].id)
        } else {
          const { rows: campCount } = await client.query(
            'SELECT count(*)::int AS total FROM ad_campaigns WHERE advertiser_id = $1',
            [current.advertiser.id],
          )
          if (Number(campCount[0].total) <= 1) {
            await client.query('UPDATE advertisers SET name = $2 WHERE id = $1', [
              current.advertiser.id,
              patch.advertiserName,
            ])
          } else {
            const { rows: createdAdv } = await client.query(
              'INSERT INTO advertisers (name) VALUES ($1) RETURNING id',
              [patch.advertiserName],
            )
            targetAdvertiserId = String(createdAdv[0].id)
          }
        }
      }

      const campaignChanged =
        targetAdvertiserId !== current.advertiser.id ||
        has('startsAt') ||
        has('endsAt') ||
        (has('title') && merged.title && current.campaign.name === current.title)
      if (campaignChanged) {
        const nextCampaignName =
          has('title') && merged.title && current.campaign.name === current.title
            ? merged.title.slice(0, 160)
            : current.campaign.name
        await client.query(
          `UPDATE ad_campaigns
              SET advertiser_id = $2,
                  name = $3,
                  starts_at = $4,
                  ends_at = $5,
                  version = version + 1,
                  updated_at = now()
            WHERE id = $1`,
          [current.campaign.id, targetAdvertiserId, nextCampaignName, nextStartsAt, nextEndsAt],
        )
      }

      const updated = await client.query(
        `UPDATE ad_creatives
            SET type = $2, title = $3, description = $4, sponsor = $5,
                image_url = $6, image_width = $7, image_height = $8,
                target_url = $9, cta_label = $10, priority = $11, is_active = $12,
                version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $13`,
        [
          id,
          values.type,
          values.title,
          values.description,
          values.sponsor,
          values.imageUrl,
          values.imageWidth,
          values.imageHeight,
          values.targetUrl,
          values.ctaLabel,
          merged.priority,
          merged.isActive,
          current.version,
        ],
      )
      if (!updated.rowCount) {
        throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      if (has('placementCodes')) {
        await client.query('DELETE FROM ad_creative_placements WHERE creative_id = $1', [id])
        await insertPlacements(client, id, placements)
      }

      await recordAudit({
        client,
        request,
        action: 'ad.update',
        entityType: 'ad',
        entityId: id,
        before: current,
        after: {
          ...merged,
          advertiserName: has('advertiserName') ? patch.advertiserName : current.advertiser.name,
          startsAt: nextStartsAt,
          endsAt: nextEndsAt,
        },
      })
    })

    return loadAd(id)
  })

  app.delete('/ads/:id', async (request) => {
    const id = parseId(request.params.id)
    const before = await loadAd(id).catch(() => null)
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'ad_not_found' })
    const { rowCount } = await query(
      `UPDATE ad_creatives
          SET deleted_at = now(), is_active = false, version = version + 1, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    )
    if (!rowCount) throw new HttpError(409, 'این آگهی قبلاً آرشیو شده است', { code: 'already_archived' })
    await recordAudit({
      request,
      action: 'ad.archive',
      entityType: 'ad',
      entityId: id,
      before,
      after: { deletedAt: new Date().toISOString(), isActive: false },
    })
    return { ok: true }
  })

  app.post('/ads/:id/restore', async (request) => {
    const id = parseId(request.params.id)
    const before = await loadAd(id).catch(() => null)
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'ad_not_found' })
    if (!before.deletedAt) throw new HttpError(409, 'این آگهی آرشیو نشده است', { code: 'not_archived' })

    await query(
      `UPDATE ad_creatives
          SET deleted_at = NULL, is_active = true, version = version + 1, updated_at = now()
        WHERE id = $1 AND deleted_at IS NOT NULL`,
      [id],
    )
    await recordAudit({
      request,
      action: 'ad.restore',
      entityType: 'ad',
      entityId: id,
      before,
      after: { deletedAt: null, isActive: true },
    })
    return loadAd(id)
  })
}

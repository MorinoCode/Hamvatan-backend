import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { assertCreativeImageFits, loadPlacementImageRules } from '../../lib/placementImageRules.js'
import { creativeTypeSlug, placementFormatError } from '../../lib/placements.js'
import { toAdminAdRequest } from '../../lib/serialize.js'
import { enqueueNotification, placementUsage, unprocessable } from './shared.js'

export const AD_REQUEST_SELECT = `
  r.id, r.status, r.advertiser_name, r.contact_name, r.contact_email,
  r.contact_phone, r.message,
  r.placement_code, p.label_fa AS placement_label,
  r.type, r.title, r.description, r.sponsor,
  r.image_url, r.image_width, r.image_height, r.target_url, r.cta_label,
  r.review_note, r.rejection_reason, r.internal_note, r.public_token, r.duplicate_of,
  r.agreed_amount, r.last_reminder_at,
  r.assigned_to, u.display_name AS assigned_to_name,
  r.version, r.reviewed_at, r.campaign_id, r.creative_id,
  p.max_items AS placement_max_items,
  (SELECT count(*)::int
     FROM ad_creative_placements cpl
     JOIN active_ad_creatives ac ON ac.id = cpl.creative_id
    WHERE cpl.placement_id = p.id) AS placement_live_ads,
  r.created_at, r.updated_at
`

export async function loadAdRequest(id) {
  const { rows } = await query(
    `SELECT ${AD_REQUEST_SELECT}
       FROM ad_requests r
       LEFT JOIN ad_placements p ON p.code = r.placement_code
       LEFT JOIN users u ON u.id = r.assigned_to
      WHERE r.id = $1`,
    [id],
  )
  if (!rows[0]) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
  return toAdminAdRequest(rows[0])
}

export async function approveRequest({ id, options, request }) {
  const reviewedBy = request.authUser.id
  let result

  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
    const adRequest = rows[0]
    if (!adRequest) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (options.version !== undefined && Number(options.version) !== Number(adRequest.version)) {
      throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (!['pending', 'needs_info'].includes(adRequest.status)) {
      throw new HttpError(409, 'این درخواست قبلاً بررسی شده است', { code: 'already_reviewed' })
    }

    if (!adRequest.placement_code || !adRequest.type) {
      throw new HttpError(422, 'ابتدا جایگاه و قالب این درخواست را در «ویرایش» تعیین کنید', {
        code: 'request_incomplete',
        fields: { placementCode: 'جایگاه تعیین نشده است' },
      })
    }

    const { rows: placementRows } = await client.query(
      'SELECT id, code, label_fa, max_items, allowed_types FROM ad_placements WHERE code = $1 AND is_active',
      [adRequest.placement_code],
    )
    const placement = placementRows[0]
    if (!placement) {
      throw new HttpError(409, 'جایگاه این درخواست غیرفعال شده است', { code: 'placement_inactive' })
    }

    const formatError = placementFormatError([placement], creativeTypeSlug(adRequest.type))
    if (formatError) {
      throw new HttpError(409, formatError, { code: 'placement_incompatible' })
    }

    const imageRules = await loadPlacementImageRules(client, [placement.id])
    assertCreativeImageFits([placement], imageRules, adRequest.type, {
      imageUrl: adRequest.image_url,
      imageWidth: adRequest.image_width,
      imageHeight: adRequest.image_height,
    })

    const startsAt = options.startsAt ?? new Date()
    const endsAt = new Date(new Date(startsAt).getTime() + options.durationDays * 86_400_000)
    const usage = await placementUsage(client, placement.id, startsAt, endsAt)
    if (usage.live_ads >= usage.max_items) {
      if (!options.replaceCreativeId) {
        throw new HttpError(
          409,
          'ظرفیت این جایگاه پر است؛ یک آگهی را جایگزین کنید یا انتشار را زمان‌بندی کنید',
          {
            code: 'placement_full',
            fields: { replaceCreativeId: 'جایگاه پر است' },
          },
        )
      }
      const { rows: replaced } = await client.query(
        `SELECT ac.id, ac.title
           FROM active_ad_creatives ac
           JOIN ad_creative_placements cpl ON cpl.creative_id = ac.id
          WHERE ac.id = $1 AND cpl.placement_id = $2`,
        [options.replaceCreativeId, placement.id],
      )
      if (!replaced[0]) {
        throw unprocessable({ replaceCreativeId: 'آگهی قابل جایگزینی در این جایگاه پیدا نشد' })
      }
      await client.query(
        'UPDATE ad_creatives SET is_active = false, version = version + 1, updated_at = now() WHERE id = $1',
        [options.replaceCreativeId],
      )
      await recordAudit({
        client,
        request,
        action: 'ad.replace',
        entityType: 'ad',
        entityId: options.replaceCreativeId,
        before: replaced[0],
        after: { isActive: false, replacedByRequestId: id },
      })
    }

    const { rows: advertiserRows } = adRequest.contact_email
      ? await client.query(
          'SELECT id FROM advertisers WHERE lower(contact_email) = $1 ORDER BY id LIMIT 1',
          [adRequest.contact_email],
        )
      : { rows: [] }
    let advertiserId = advertiserRows[0]?.id
    if (!advertiserId) {
      const { rows: created } = await client.query(
        'INSERT INTO advertisers (name, contact_email) VALUES ($1, $2) RETURNING id',
        [adRequest.advertiser_name, adRequest.contact_email],
      )
      advertiserId = created[0].id
    }

    const agreedAmount =
      options.agreedAmount === undefined ? adRequest.agreed_amount : options.agreedAmount
    const campaignName = `${adRequest.advertiser_name} — ${placement.label_fa}`.slice(0, 160)
    const { rows: campaignRows } = await client.query(
      `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at, budget_total)
       VALUES ($1, $2, 'active', $3, $4, $5)
       RETURNING id`,
      [advertiserId, campaignName, startsAt, endsAt, agreedAmount],
    )
    const campaignId = campaignRows[0].id

    const { rows: creativeRows } = await client.query(
      `INSERT INTO ad_creatives
         (campaign_id, type, title, description, sponsor,
          image_url, image_width, image_height, target_url, cta_label, priority, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, true)
       RETURNING id`,
      [
        campaignId,
        adRequest.type,
        adRequest.title,
        adRequest.description,
        adRequest.sponsor || adRequest.advertiser_name,
        adRequest.image_url,
        adRequest.image_width,
        adRequest.image_height,
        adRequest.target_url,
        adRequest.cta_label,
      ],
    )
    const creativeId = creativeRows[0].id

    await client.query(
      'INSERT INTO ad_creative_placements (creative_id, placement_id) VALUES ($1, $2)',
      [creativeId, placement.id],
    )

    await client.query(
      `UPDATE ad_requests
          SET status = 'approved', campaign_id = $2, creative_id = $3,
              agreed_amount = $5,
              rejection_reason = NULL, review_note = NULL, reviewed_at = now(),
              reviewed_by = $4, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, campaignId, creativeId, reviewedBy, agreedAmount],
    )

    await recordAudit({
      client,
      request,
      action: 'request.approve',
      entityType: 'ad_request',
      entityId: id,
      before: { status: adRequest.status },
      after: { status: 'approved', campaignId: String(campaignId), creativeId: String(creativeId) },
    })
    if (adRequest.contact_email) {
      await enqueueNotification(client, {
        requestId: id,
        recipient: adRequest.contact_email,
        template: 'request_approved',
        payload: {
          title: adRequest.title,
          placement: placement.code,
          publicToken: adRequest.public_token,
        },
      })
    }
    result = { campaignId, creativeId }
  })

  return { ...(await loadAdRequest(id)), ...result }
}

export async function rejectRequest({ id, note, reason, version, request }) {
  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
    const before = rows[0]
    if (!before) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (!['pending', 'needs_info'].includes(before.status)) {
      throw new HttpError(409, 'این درخواست قبلاً بررسی شده است', { code: 'already_reviewed' })
    }
    await client.query(
      `UPDATE ad_requests
          SET status = 'rejected', review_note = $2, rejection_reason = $3,
              reviewed_at = now(), reviewed_by = $4, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, note, reason, request.authUser.id],
    )
    await recordAudit({
      client,
      request,
      action: 'request.reject',
      entityType: 'ad_request',
      entityId: id,
      before: { status: before.status },
      after: { status: 'rejected', reason: reason ?? null, note: note ?? null },
    })
    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: id,
        recipient: before.contact_email,
        template: 'request_rejected',
        payload: {
          title: before.title,
          reason: reason ?? null,
          note: note ?? null,
          publicToken: before.public_token,
        },
      })
    }
  })
  return loadAdRequest(id)
}

export async function needsInfoRequest({ id, note, version, request }) {
  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
    const before = rows[0]
    if (!before) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (!['pending', 'needs_info'].includes(before.status)) {
      throw new HttpError(409, 'این درخواست قبلاً بررسی شده است', { code: 'already_reviewed' })
    }
    await client.query(
      `UPDATE ad_requests
          SET status = 'needs_info', review_note = $2, reviewed_at = now(),
              reviewed_by = $3, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, note, request.authUser.id],
    )
    await recordAudit({
      client,
      request,
      action: 'request.needs_info',
      entityType: 'ad_request',
      entityId: id,
      before: { status: before.status },
      after: { status: 'needs_info', note },
    })
    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: id,
        recipient: before.contact_email,
        template: 'request_needs_info',
        payload: { title: before.title, note, publicToken: before.public_token },
      })
    }
  })
  return loadAdRequest(id)
}

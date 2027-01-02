import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../httpError.js'
import { detectImage } from '../imageFile.js'
import { assertImageDimensions, normalizeClassifiedImages, priceFieldErrors } from '../listingSubmission.js'
import {
  CLASSIFIED_SELECT_COLUMNS,
  EMPLOYMENT_TYPES,
  JOB_SELECT_COLUMNS,
  RENEWAL_DAYS,
  RENEWAL_THROTTLE_HOURS,
  conflict,
  loadManagedRow,
  loadOwnedRow,
  managedListingResponse,
  ownedListingResponse,
  parseEditBody,
  resolveCategory,
  resolveCity,
  tableFor,
} from './shared.js'

export async function listUserListings(userId) {
  const uid = String(userId)
  const [jobsResult, classifiedsResult] = await Promise.all([
    query(
      `SELECT ${JOB_SELECT_COLUMNS}
         FROM job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        WHERE j.user_id = $1
        ORDER BY j.created_at DESC, j.id DESC
        LIMIT 100`,
      [uid],
    ),
    query(
      `SELECT ${CLASSIFIED_SELECT_COLUMNS}
         FROM classified_ads a
         JOIN classified_categories c ON c.id = a.category_id
         LEFT JOIN locations l ON l.id = a.location_id
        WHERE a.user_id = $1
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT 100`,
      [uid],
    ),
  ])

  const items = [
    ...jobsResult.rows.map((row) => ownedListingResponse(row, 'job')),
    ...classifiedsResult.rows.map((row) => ownedListingResponse(row, 'classified')),
  ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

  return { items }
}

export async function getUserManagedListing(kind, id, userId) {
  return ownedListingResponse(await loadOwnedRow(kind, id, userId, { query }), kind)
}

async function editRowInTransaction(kind, loadRow, body) {
  tableFor(kind)
  const payload = parseEditBody(kind, body)

  if (kind === 'job') {
    if (payload.salaryMin !== null && payload.salaryMax !== null && payload.salaryMin > payload.salaryMax) {
      throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
        code: 'validation_failed',
        fields: { salaryMin: 'حداقل حقوق نباید بیشتر از حداکثر باشد' },
      })
    }
  } else {
    const priceErrors = priceFieldErrors(payload)
    if (priceErrors) {
      throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
        code: 'validation_failed',
        fields: priceErrors,
      })
    }
    if (payload.images !== undefined || payload.imageUrl !== undefined) {
      const dimensionErrors = assertImageDimensions({
        images: payload.images,
        imageUrl: payload.imageUrl,
        imageWidth: payload.imageWidth ?? null,
        imageHeight: payload.imageHeight ?? null,
      })
      if (dimensionErrors) {
        throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
          code: 'validation_failed',
          fields: dimensionErrors,
        })
      }
    }
  }

  await withTransaction(async (client) => {
    const row = await loadRow(client)
    if (row.closed_at) throw conflict('این آگهی بسته شده است و قابل ویرایش نیست', 'listing_closed')
    if (row.status === 'rejected') {
      throw conflict('این آگهی رد شده است و قابل ویرایش نیست', 'listing_rejected')
    }

    const categoryId = await resolveCategory(kind, payload.categorySlug, client)
    const locationId = await resolveCity(payload.citySlug, client)

    const params = [
      row.id,
      payload.title,
      payload.description,
      categoryId,
      locationId,
      ...(kind === 'job'
        ? [
            EMPLOYMENT_TYPES[payload.employmentType],
            payload.companyName,
            payload.contactEmail,
            payload.applyUrl,
            payload.salaryMin,
            payload.salaryMax,
            payload.contactPhone,
          ]
        : [
            payload.priceType,
            payload.priceAmount,
            payload.contactName,
            payload.contactEmail,
            payload.contactPhone,
          ]),
    ]

    let expiresAtClause = ''
    if (row.expires_at && row.expires_at <= new Date()) {
      params.push(RENEWAL_DAYS)
      expiresAtClause = `, expires_at = now() + ($${params.length}::int * interval '1 day')`
    }
    const setClause =
      kind === 'job'
        ? `SET title = $2, description = $3, category_id = $4, location_id = $5,
          employment_type = $6, company_name = $7, contact_email = $8,
          apply_url = $9, salary_min = $10, salary_max = $11, contact_phone = $12,
          status = 'pending_review', reviewed_at = NULL, reviewed_by = NULL,
          version = version + 1, updated_at = now()${expiresAtClause}`
        : `SET title = $2, description = $3, category_id = $4, location_id = $5,
          price_type = $6, price_amount = $7, contact_name = $8,
          contact_email = $9, contact_phone = $10,
          status = 'pending_review', reviewed_at = NULL, reviewed_by = NULL,
          version = version + 1, updated_at = now()${expiresAtClause}`

    await client.query(`UPDATE ${tableFor(kind)} ${setClause} WHERE id = $1`, params)

    const nextGallery = kind === 'classified' ? normalizeClassifiedImages(payload) : undefined
    if (kind === 'classified' && nextGallery !== undefined) {
      await client.query('DELETE FROM classified_ad_images WHERE ad_id = $1', [row.id])
      for (let index = 0; index < nextGallery.length; index += 1) {
        const entry = nextGallery[index]
        const fileName = path.basename(entry.url)
        const filePath = path.join(config.uploads.dir, fileName)
        let realWidth = entry.width ?? 800
        let realHeight = entry.height ?? 600
        try {
          const info = await stat(filePath)
          if (info.isFile()) {
            const fileBuffer = await readFile(filePath)
            const image = detectImage(fileBuffer)
            if (image) {
              realWidth = image.width
              realHeight = image.height
            }
          }
        } catch {
          // اگر فایل در دیسک محلی نبود، از ابعاد اعتبارسنجی‌شده استفاده می‌شود.
        }
        await client.query(
          `INSERT INTO classified_ad_images (ad_id, url, width, height, sort_order)
           VALUES ($1, $2, $3, $4, $5)`,
          [row.id, entry.url, realWidth, realHeight, index],
        )
      }
    }
  })
}

export async function editManagedListing(kind, token, body) {
  await editRowInTransaction(kind, (client) => loadManagedRow(kind, token, client, { forUpdate: true }), body)
  return managedListingResponse(await loadManagedRow(kind, token, { query }), kind)
}

export async function editUserManagedListing(kind, id, userId, body) {
  await loadOwnedRow(kind, id, userId, { query })
  await editRowInTransaction(kind, (client) => loadOwnedRow(kind, id, userId, client, { forUpdate: true }), body)
  return ownedListingResponse(await loadOwnedRow(kind, id, userId, { query }), kind)
}

async function renewRowInTransaction(kind, loadRow) {
  const table = tableFor(kind)

  await withTransaction(async (client) => {
    const row = await loadRow(client)
    if (row.closed_at) throw conflict('این آگهی بسته شده است و قابل تمدید نیست', 'listing_closed')
    if (row.status !== 'active' && row.status !== 'expired') {
      throw conflict('فقط آگهی منتشرشده یا منقضی قابل تمدید است', 'not_renewable')
    }

    const { rows: throttle } = await client.query(
      `SELECT renewed_at > now() - ($2::int * interval '1 hour') AS too_soon
         FROM ${table} WHERE id = $1`,
      [row.id, RENEWAL_THROTTLE_HOURS],
    )
    if (throttle[0]?.too_soon) {
      throw new HttpError(429, 'این آگهی به‌تازگی تمدید شده است؛ کمی بعد دوباره تلاش کنید', {
        code: 'renew_too_soon',
      })
    }

    await client.query(
      `UPDATE ${table}
          SET status = 'active',
              published_at = now(),
              expires_at = LEAST(
                greatest(coalesce(expires_at, now()), now()) + ($2::int * interval '1 day'),
                now() + interval '90 days'
              ),
              expiry_reminded_at = NULL,
              renewed_at = now(), updated_at = now()
        WHERE id = $1`,
      [row.id, RENEWAL_DAYS],
    )
  })
}

export async function renewManagedListing(kind, token) {
  await renewRowInTransaction(kind, (client) => loadManagedRow(kind, token, client, { forUpdate: true }))
  return managedListingResponse(await loadManagedRow(kind, token, { query }), kind)
}

export async function renewUserManagedListing(kind, id, userId) {
  await renewRowInTransaction(kind, (client) => loadOwnedRow(kind, id, userId, client, { forUpdate: true }))
  return ownedListingResponse(await loadOwnedRow(kind, id, userId, { query }), kind)
}

async function closeRowInTransaction(kind, loadRow) {
  const table = tableFor(kind)

  await withTransaction(async (client) => {
    const row = await loadRow(client)
    if (row.status === 'rejected') {
      throw conflict('این آگهی رد شده است و قابل بستن نیست', 'listing_rejected')
    }
    if (row.closed_at) return

    await client.query(
      `UPDATE ${table}
          SET status = 'expired', closed_at = now(), updated_at = now()
        WHERE id = $1`,
      [row.id],
    )
  })
}

export async function closeManagedListing(kind, token) {
  await closeRowInTransaction(kind, (client) => loadManagedRow(kind, token, client, { forUpdate: true }))
  return managedListingResponse(await loadManagedRow(kind, token, { query }), kind)
}

export async function closeUserManagedListing(kind, id, userId) {
  await closeRowInTransaction(kind, (client) => loadOwnedRow(kind, id, userId, client, { forUpdate: true }))
  return ownedListingResponse(await loadOwnedRow(kind, id, userId, { query }), kind)
}

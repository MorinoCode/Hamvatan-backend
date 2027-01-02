import { randomUUID } from 'node:crypto'
import { withTransaction } from '../../db/pool.js'
import { HttpError } from '../httpError.js'
import { verifyManageToken } from '../manageToken.js'
import { conflict, invalidToken, loadManagedRow, tableFor } from './shared.js'

export async function rotateManagementToken(kind, token) {
  const table = tableFor(kind)
  const newToken = randomUUID()
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)

  await withTransaction(async (client) => {
    const row = await loadManagedRow(kind, token, client, { forUpdate: true })
    if (row.closed_at) throw conflict('این آگهی بسته شده است و لینک آن قابل تمدید نیست', 'listing_closed')
    if (row.status === 'rejected') {
      throw conflict('این آگهی رد شده است و لینک آن قابل تمدید نیست', 'listing_rejected')
    }

    const { rows } = await client.query(
      `UPDATE ${table}
          SET public_token = $1,
              manage_token_expires_at = $2,
              updated_at = now()
        WHERE id = $3
        RETURNING id`,
      [newToken, expiresAt, row.id],
    )
    if (!rows[0]) throw invalidToken()
  })

  return { token: newToken, expiresAt: expiresAt.toISOString() }
}

export async function exchangeEmailManageToken(expectedKind, emailToken) {
  const verified = verifyManageToken(emailToken)
  if (!verified.valid) {
    throw new HttpError(400, 'لینک ایمیل نامعتبر یا منقضی شده است.', {
      code: 'invalid_email_token',
      error: verified.error,
    })
  }
  const payload = verified.payload
  if (
    payload?.type !== 'email_manage_link' ||
    payload?.kind !== expectedKind ||
    !/^\d{1,18}$/.test(String(payload?.sub ?? ''))
  ) {
    throw new HttpError(400, 'لینک ایمیل نامعتبر یا منقضی شده است.', {
      code: 'invalid_email_token',
      error: 'Invalid token payload',
    })
  }

  const table = tableFor(expectedKind)
  const newToken = randomUUID()
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)

  await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, status, closed_at, contact_email
         FROM ${table}
        WHERE id = $1
        FOR UPDATE`,
      [payload.sub],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(400, 'لینک ایمیل نامعتبر یا منقضی شده است.', {
        code: 'invalid_email_token',
      })
    }
    if (
      payload.email &&
      row.contact_email &&
      String(row.contact_email).toLowerCase() !== String(payload.email).toLowerCase()
    ) {
      throw new HttpError(400, 'لینک ایمیل نامعتبر یا منقضی شده است.', {
        code: 'invalid_email_token',
      })
    }
    if (row.closed_at) {
      throw conflict('این آگهی بسته شده است و لینک آن قابل تمدید نیست', 'listing_closed')
    }
    if (row.status === 'rejected') {
      throw conflict('این آگهی رد شده است و لینک آن قابل تمدید نیست', 'listing_rejected')
    }

    await client.query(
      `UPDATE ${table}
          SET public_token = $1,
              manage_token_expires_at = $2,
              updated_at = now()
        WHERE id = $3`,
      [newToken, expiresAt, row.id],
    )
  })

  return { token: newToken, expiresIn: '30 days', expiresAt: expiresAt.toISOString() }
}

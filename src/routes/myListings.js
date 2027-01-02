import { requireAuth } from '../lib/authGuard.js'
import { HttpError } from '../lib/httpError.js'
import {
  closeUserManagedListing,
  editUserManagedListing,
  getUserManagedListing,
  listUserListings,
  renewUserManagedListing,
} from '../lib/listingManagement.js'

const VALID_KINDS = new Set(['job', 'classified'])

function assertKind(raw) {
  const kind = String(raw ?? '')
  if (!VALID_KINDS.has(kind)) {
    throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
  }
  return kind
}

// مدیریت آگهی‌های کاربر از داخل پروفایل حساب کاربری (/account).
// تمام مسیرها نشست معتبر و مالکیت ردیف (user_id = request.authUser.id) را بررسی می‌کنند.
export async function myListingsRoutes(app) {
  app.addHook('preHandler', requireAuth())
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })

  app.get('/', async (request) => listUserListings(request.authUser.id))

  app.get('/:kind/:id', async (request) => {
    const kind = assertKind(request.params.kind)
    return getUserManagedListing(kind, request.params.id, request.authUser.id)
  })

  app.patch('/:kind/:id', async (request) => {
    const kind = assertKind(request.params.kind)
    return editUserManagedListing(kind, request.params.id, request.authUser.id, request.body ?? {})
  })

  app.post('/:kind/:id/renew', async (request) => {
    const kind = assertKind(request.params.kind)
    return renewUserManagedListing(kind, request.params.id, request.authUser.id)
  })

  app.post('/:kind/:id/close', async (request) => {
    const kind = assertKind(request.params.kind)
    return closeUserManagedListing(kind, request.params.id, request.authUser.id)
  })
}

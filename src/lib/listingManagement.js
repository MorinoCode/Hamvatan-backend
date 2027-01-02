import { query } from '../db/pool.js'
import {
  LISTING_TABLES,
  RENEWAL_DAYS,
  invalidToken,
  loadManagedRow as loadManagedRowWithClient,
  managedListingResponse,
} from './listingManagement/shared.js'

export { LISTING_TABLES, RENEWAL_DAYS, invalidToken, managedListingResponse }

export function loadManagedRow(kind, token, client = { query }, options) {
  return loadManagedRowWithClient(kind, token, client, options)
}

export { exchangeEmailManageToken, rotateManagementToken } from './listingManagement/tokens.js'
export {
  closeManagedListing,
  closeUserManagedListing,
  editManagedListing,
  editUserManagedListing,
  getUserManagedListing,
  listUserListings,
  renewManagedListing,
  renewUserManagedListing,
} from './listingManagement/actions.js'

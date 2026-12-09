import type {
  OfferSyncInput,
  OfferSyncProgressEvent,
  OfferSyncResult
} from '../../shared/types/offerSync'

export async function syncPreparedOffers(
  input: OfferSyncInput,
  onProgress?: (event: OfferSyncProgressEvent) => void
): Promise<OfferSyncResult> {
  void input
  void onProgress
  throw new Error(
    'RETIRED_LEGACY_DB_WRITER: offerSyncService.syncPreparedOffers is retired in WPR-007B. Use CatalogPublicationService (WPR v2.0).'
  )
}

export async function syncApprovedOffers(
  target: string | OfferSyncInput,
  onProgress?: (event: OfferSyncProgressEvent) => void,
  syncOptions?: { forceRePublish?: boolean; supabaseClient?: any }
): Promise<OfferSyncResult> {
  void target
  void onProgress
  void syncOptions
  throw new Error(
    'RETIRED_LEGACY_DB_WRITER: offerSyncService.syncApprovedOffers is retired in WPR-007B. Use CatalogPublicationService (WPR v2.0).'
  )
}

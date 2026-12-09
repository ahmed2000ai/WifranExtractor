import type { PersistImportTrackingInput, PersistImportTrackingResult } from '../../shared/types/importTracking'

export async function persistImportTracking(
  input: PersistImportTrackingInput
): Promise<PersistImportTrackingResult> {
  void input
  return {
    ok: false,
    error: {
      code: 'RETIRED_LEGACY_DB_WRITER',
      message:
        'importTrackingService.persistImportTracking is retired in WPR-007B. Use CatalogPublicationService (WPR v2.0).'
    }
  }
}

import type {
  OfferPreparationInput,
  OfferPreparationResult
} from '../../shared/types/offerPayload'

export async function prepareOffersForSync(
  input: OfferPreparationInput
): Promise<OfferPreparationResult> {
  void input
  throw new Error(
    'RETIRED_LEGACY_DB_WRITER: offerPreparationService.prepareOffersForSync is retired in WPR-007B. Use CatalogPublicationService (WPR v2.0).'
  )
}

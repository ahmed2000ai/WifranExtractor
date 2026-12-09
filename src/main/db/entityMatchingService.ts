import type {
  EntityMatchingInput,
  EntityMatchingResult
} from '../../shared/types/entityMatching'

export async function matchEntitiesForRows(
  input: EntityMatchingInput
): Promise<EntityMatchingResult> {
  void input
  throw new Error(
    'RETIRED_LEGACY_DB_WRITER: entityMatchingService.matchEntitiesForRows is retired in WPR-007F. Use CatalogPublicationService (WPR v2.0).'
  )
}

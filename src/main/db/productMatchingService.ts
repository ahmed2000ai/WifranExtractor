import type { EntityMatchIssue } from '../../shared/types/entityMatching'

export async function matchOrCreateProduct(
  input: {
    productNameAr: string | null
    productNameEn: string | null
    descriptionAr?: string | null
    descriptionEn?: string | null
    brandId?: string | null
    categoryId?: string | null
    packSizeValue?: number | null
    packSizeUnit?: string | null
    autoCreate?: boolean
    contractV2?: any
    assortmentStatus?: string | null
    exactIdentityStatus?: string | null
  },
  options?: { supabaseClient?: any }
): Promise<{
  productId: string | number | null
  created: boolean
  issues: EntityMatchIssue[]
}> {
  void input
  void options
  throw new Error(
    'RETIRED_LEGACY_DB_WRITER: productMatchingService.matchOrCreateProduct is retired in WPR-007F. Use CatalogPublicationService (WPR v2.0).'
  )
}

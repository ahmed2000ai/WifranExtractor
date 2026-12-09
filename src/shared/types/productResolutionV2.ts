/**
 * WIFRAN-WPR-006A: Frozen Product Resolver v2.0 Contracts & Extractor Session Types
 */

export const WPR_INPUT_SCHEMA_VERSION = 'wifran.product_resolution.input/1.0' as const
export const WPR_OUTPUT_SCHEMA_VERSION = 'wifran.product_resolution.output/2.0' as const
export const WPR_TAXONOMY_VERSION = '1.0' as const
export const WPR_TAXONOMY_SHA256 = '06085691c7a0829c00af36981a88d6c72afd8640dc980c23d87777084dd91722' as const
export const WPR_MAX_OFFERS_PER_BATCH = 800

export type WprIdentityType = 'packaged_product' | 'generic_product' | 'non_grocery_product'
export type WprProductQuality = 'supported' | 'provisional'
export type WprLinkQuality = 'supported' | 'likely'
export type WprOfferStatus = 'mapped' | 'non_item' | 'unidentified'
export type WprOfferScope = 'single' | 'assortment' | 'bundle' | 'unknown'
export type WprOfferCoverage = 'complete' | 'partial'
export type WprDecisionBasis = 'text' | 'image'
export type WprPackagingType =
  | 'individual'
  | 'manufacturer_multipack'
  | 'manufacturer_bonus'
  | 'unknown'
  | 'not_applicable'
export type WprSaleUnitType =
  | 'piece'
  | 'pack'
  | 'box'
  | 'tray'
  | 'weight'
  | 'volume'
  | 'set'
  | 'unknown'
export type WprCategoryAction = 'assign' | 'confirm' | 'change_proposed'

export interface WprInputSubItem {
  sub_item_ref: string
  product_name_ar: string | null
  product_name_en: string | null
  variant_or_flavor: string | null
  each_size_value: number | null
  each_size_unit: string | null
  manufacturer_pack_count: number | null
  retailer_checkout_multibuy_qty: number | null
  printed_retailer_sku_code: string | null
  pack_text: string | null
}

export interface WprInputOfferRecord {
  offer_unique_id: string
  retailer: string
  batch_id: string
  leaflet_id: string
  page_number: number
  source_offer_id: string
  raw_arabic_title: string | null
  raw_english_title: string | null
  pack_text: string | null
  raw_size_text: string | null
  raw_promo_badge_text: string | null
  raw_shared_caption_text: string | null
  assortment_status: string | null
  is_enumerated_list_complete: boolean | null
  visible_variant_count?: number | null
  sub_items: WprInputSubItem[]
  quantity_and_promo: {
    sale_basis: string | null
    is_per_weight_pricing: boolean
    each_size_value: number | null
    each_size_unit: string | null
    manufacturer_pack_count: number | null
    retailer_checkout_multibuy_qty: number | null
    factory_bonus_paid_qty: number | null
    factory_bonus_free_qty: number | null
    customer_limit_pcs: number | null
    loyalty_required: boolean
    promo_conditions: string | null
  }
  printed_retailer_sku_codes: string[]
  non_grocery_specs: Record<string, any> | null
  evidence_conflicts: string[]
  image_file: string
}

export interface WprInputManifest {
  schema_version: typeof WPR_INPUT_SCHEMA_VERSION
  batch_id: string
  extraction_session_id?: string
  batch_version?: number
  generated_at: string
  offer_count: number
  taxonomy_version: typeof WPR_TAXONOMY_VERSION
  source_leaflets: Array<{
    batch_id: string
    leaflet_id: string
    retailer: string
  }>
  catalog_snapshot_sha256: string
}

export interface WprNewProductV2 {
  new_ref: string
  name_en: string
  name_ar: string
  brand_en: string | null
  brand_ar: string | null
  variant_en: string | null
  variant_ar: string | null
  package_form: string | null
  model: string | null
  unbranded: boolean
  identity_type: WprIdentityType
  quality: WprProductQuality
  category: string
  size_value: number | null
  size_unit: 'g' | 'ml' | 'piece' | null
  pack_count: number | null
  packaging: WprPackagingType
  sale_unit_type: WprSaleUnitType
  attributes: Record<string, string | number | boolean>
  brand_id: string | null
  identity_fingerprints: string[]
}

export interface WprOfferLinkV2 {
  product_id?: number | string
  new_ref?: string
  category: string
  quality: WprLinkQuality
  sub: string | null
  note: string | null
  source_correction: string | null
  exact_identity_candidate: boolean
}

export interface WprOfferMatchV2 {
  id: string
  status: WprOfferStatus
  scope: WprOfferScope
  coverage: WprOfferCoverage
  basis: WprDecisionBasis
  note: string | null
  category: string | null
  matches: WprOfferLinkV2[]
}

export interface WprExistingProductCategoryV2 {
  product_id: number | string
  category: string
  previous_category: string | null
  action: WprCategoryAction
}

export interface WprOutputSummaryV2 {
  input_offers: number
  processed_offers: number
  pending_offers: number
  mapped_offers: number
  non_item_offers: number
  unidentified_offers: number
  existing_only_offers: number
  new_only_offers: number
  mixed_offers: number
  existing_product_links: number
  distinct_existing_products: number
  new_product_links: number
  new_products: number
  supported_new_products: number
  provisional_new_products: number
  supported_links: number
  likely_links: number
  partial_scope_offers: number
  offers_with_exact_identity_candidate: number
  image_inspected_offers: number
  source_identity_corrections: number
  initial_commits?: number
  revision_commits?: number
}

export interface WprOutputV2Payload {
  schema_version: typeof WPR_OUTPUT_SCHEMA_VERSION
  batch_id: string
  taxonomy_version: typeof WPR_TAXONOMY_VERSION
  input_archive_sha256: string
  taxonomy_sha256: string
  normalized_offers_sha256: string
  catalog_sha256: string
  catalog_snapshot_sha256: string
  job_status: 'complete' | string
  new_products: WprNewProductV2[]
  offer_matches: WprOfferMatchV2[]
  existing_product_categories: WprExistingProductCategoryV2[]
  images_inspected?: string[]
  summary?: Partial<WprOutputSummaryV2>
}

export interface WprExcludedOfferDisposition {
  offerUniqueId: string
  batchOfferKey: string
  sourceOfferId: string
  leafletId: string
  pageNumber: number
  reason: string
  excludedAt: string
  recoverableForReexport?: boolean
  titleAr?: string | null
  titleEn?: string | null
  promoPrice?: number | null
  originalPrice?: number | null
  offerCardCropPath?: string | null
  rawSnapshot?: Record<string, any> | null
}

export interface WprNonItemExclusionRecord {
  offerUniqueId: string
  batchOfferKey: string
  resBatchId: string
  sourceOfferId: string
  leafletId: string
  pageNumber: number
  titleAr: string | null
  titleEn: string | null
  offerCardCropPath: string | null
  basis: WprDecisionBasis
  scope: WprOfferScope
  coverage: WprOfferCoverage
  exclusionReason: string
  excludedAt: string
}

export type WprResolutionBatchStatus =
  | 'exported'
  | 'imported'
  | 'reconciled'
  | 'rejected'
  | 'superseded'

export interface WprValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
  validatedOfferIds?: string[]
  recalculatedSummary: WprOutputSummaryV2 | null
}

export interface WprResolutionBatchRecord {
  resBatchId: string
  extractionSessionId: string
  parentBatchId: string
  batchIndex: number
  totalBatches: number
  batchVersion: number
  zipFileName: string
  zipPath: string
  offerCount: number
  catalogSourceMode?: 'live_db' | 'explicit_offline_test'
  catalogProductCount?: number
  catalogBrandCount?: number
  expectedOfferIds: string[]
  offerKeyByUniqueId: Record<string, string>
  uniqueIdByOfferKey: Record<string, string>
  sourceLeaflets: Array<{
    batch_id: string
    leaflet_id: string
    retailer: string
    offer_count: number
  }>
  inputArchiveSha256: string
  taxonomySha256: string
  normalizedOffersSha256: string
  catalogSha256: string
  catalogSnapshotSha256: string
  catalogProductIds: Array<number | string>
  status: WprResolutionBatchStatus
  exportedAt: string
  importedAt: string | null
  importedOperationId: string | null
  importedResultSha256: string | null
  importedFileName: string | null
  validationResult: WprValidationResult | null
}

export interface WprImportOperationRecord {
  importOperationId: string
  resBatchId: string
  batchVersion: number
  fileName: string | null
  resultSha256: string
  outcome: 'accepted' | 'idempotent_replay' | 'rejected'
  errors: string[]
  importedAt: string
}

export interface WprReconciledOfferDecision {
  offerUniqueId: string
  batchOfferKey: string
  resBatchId: string
  status: WprOfferStatus
  scope: WprOfferScope
  coverage: WprOfferCoverage
  basis: WprDecisionBasis
  note: string | null
  approvedTaxonomyId: string | null
  primaryMatchType: 'existing' | 'new_supported' | 'new_provisional' | 'non_item' | 'unidentified'
  reconciledTemporaryKey: string | null
  existingProductId: string | null
  associationQuality: WprLinkQuality | null
  exactIdentityCandidate: boolean
  exactComparisonAllowed: boolean
  publicationReady: boolean
  autoExcludedNonItem?: boolean
  requiresExceptionalReview: boolean
  reviewReasons: string[]
  memberLinks: Array<{
    targetKind: 'existing' | 'new'
    existingProductId: string | null
    reconciledTemporaryKey: string | null
    qualifiedNewRef: string | null
    approvedTaxonomyId: string
    quality: WprLinkQuality
    sub: string | null
    subItemPrice?: number | null
    subItemTitleEn?: string | null
    subItemTitleAr?: string | null
    subItemSizeValue?: number | null
    subItemSizeUnit?: string | null
    subItemPackCount?: number | null
    note: string | null
    sourceCorrection: string | null
    exactIdentityCandidate: boolean
  }>
}

export interface WprReconciliationSummary {
  reconciledAt: string
  totalReconciledOffers: number
  mappedOffersCount: number
  nonItemOffersCount: number
  unidentifiedOffersCount: number
  existingMatchesCount: number
  newProductDefinitionsTotal: number
  newProductsMergedAcrossBatchesCount: number
  newProductsDeduplicatedAgainstDbCount: number
  supportedNewProductsCount: number
  provisionalNewProductsCount: number
  newBrandsStagedCount: number
  reusedBrandsCount: number
  categoryAssignmentsCount: number
  categoryConflictsResolvedCount?: number
  publicationReadyOffersCount: number
  exceptionalReviewOffersCount: number
  autoExcludedNonItemCount?: number
  nonItemExclusions?: WprNonItemExclusionRecord[]
  decisionsByOfferKey: Record<string, WprReconciledOfferDecision>
  warnings: string[]
}

export interface WprSessionCompletenessGate {
  totalExtractedOffers: number
  totalEligibleOffers: number
  excludedOffersCount: number
  totalExportedOffers: number
  validatedOffersCount: number
  outstandingOffersCount: number
  totalBatchesCount: number
  validatedBatchesCount: number
  outstandingBatchesCount: number
  productBearingOffersCount: number
  nonItemPromotionsCount: number
  unidentifiedOffersCount: number
  publicationReadyOffersCount: number
  exceptionalReviewOffersCount: number
  autoExcludedNonItemCount?: number
  allBatchesValidated: boolean
  idSetCoverageVerified?: boolean
  reconciliationComplete: boolean
  canContinueToPublication: boolean
  blockingReasons: string[]
}

export interface WprResolutionSessionState {
  schemaVersion: 'wifran.wpr_session/2.0'
  extractionSessionId: string
  batchId: string
  databaseContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
  catalogSourceMode?: 'live_db' | 'explicit_offline_test'
  isolatedOfflineTestOnly?: boolean
  resetGeneration?: number | null
  catalogEpochId?: string | null
  staleEpochReason?: string | null
  catalogProductCount?: number
  catalogBrandCount?: number
  eligibleOfferIds?: string[]
  createdAt: string
  updatedAt: string
  totalExtractedOffers: number
  totalEligibleOffers: number
  excludedOffers: WprExcludedOfferDisposition[]
  batches: WprResolutionBatchRecord[]
  imports: WprImportOperationRecord[]
  reconciliation: WprReconciliationSummary | null
  completenessGate: WprSessionCompletenessGate
}

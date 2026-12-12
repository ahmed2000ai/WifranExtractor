/**
 * WIFRAN-WPR-009E: Wifran Offer Recovery v1.0 (WOR) Contracts & Overlay Types
 */

export const WOR_INPUT_SCHEMA_VERSION_1_0 = 'wifran.offer_recovery.input/1.0' as const
export const WOR_OUTPUT_SCHEMA_VERSION_1_0 = 'wifran.offer_recovery.output/1.0' as const
export const WOR_INPUT_SCHEMA_VERSION = 'wifran.offer_recovery.input/1.1' as const
export const WOR_OUTPUT_SCHEMA_VERSION = 'wifran.offer_recovery.output/1.1' as const
export const WOR_POLICY_VERSION = '1.1' as const
export const WOR_LEGACY_PROMOTION_ONLY_REVIEW_QUESTION =
  'Retain this as a promotion-only record (no comparable advertised price)?' as const

export type WorSupportedProtocolVersion = '1.0' | '1.1'
export type WorPromotionOnlyReasonCode = 'DISCOUNT_WITHOUT_PRICE' | 'UNDEFINED_BASKET'

export const WOR_SUPPORTED_ENUMS = {
  price_basis: [
    'each',
    'per_item',
    'per_pack',
    'per_package',
    'buy_n',
    'multi_buy_checkout',
    'per_kg',
    'per_liter',
    'factory_packaged_bonus',
    'buy_x_get_y_checkout',
    'shared_assortment',
    'unknown'
  ],
  sale_unit_type: [
    'kg',
    'g',
    'liter',
    'ml',
    'piece',
    'pack',
    'box',
    'tray',
    'diaper',
    'wash',
    'capsule',
    'egg',
    'sheet',
    'roll',
    'set',
    'unknown'
  ],
  promo_mechanic: [
    'standard_price',
    'price_cut',
    'single_unit',
    'sealed_multipack',
    'weighed_per_kg',
    'multi_buy_checkout',
    'factory_bonus_pack',
    'multi_buy',
    'bogo',
    'buy_x_get_y_checkout',
    'piece_or_tray',
    'bundle',
    'unknown'
  ],
  measurement_unit: [
    'kg',
    'g',
    'liter',
    'ml',
    'piece',
    'pack',
    'box',
    'tray',
    'diaper',
    'wash',
    'capsule',
    'egg',
    'sheet',
    'roll',
    'cm',
    'mm',
    'm',
    'inch'
  ]
} as const

export interface WorSnapshot {
  extraction_session_id: string
  catalog_epoch_id: string
  reset_generation: number
  state_sha256: string
  wpr_session_digest?: string | null
  protocol_version?: WorSupportedProtocolVersion
}

export interface WorInputPart {
  id: string
  evidence: Record<string, any>
}

export interface WorInputImage {
  path: string
  kind: 'offer_crop' | 'page'
}

export interface WorInputCandidate {
  id: string
  source_offer_id: string
  leaflet_id: string
  source_document_id: string
  source_anchor: string
  page_number: number
  revision_sha256: string
  issues: string[]
  current_offer: Record<string, any>
  resolution: Record<string, any> | null
  parts: WorInputPart[]
  images: WorInputImage[]
  context?: Record<string, any>
}

export interface WorInputManifest {
  schema_version: typeof WOR_INPUT_SCHEMA_VERSION | typeof WOR_INPUT_SCHEMA_VERSION_1_0
  protocol_version?: WorSupportedProtocolVersion
  batch_id: string
  recovery_id: string
  snapshot: WorSnapshot
  files: Record<string, string>
  enums: {
    price_basis: string[]
    sale_unit_type: string[]
    promo_mechanic: string[]
    measurement_unit: string[]
  }
}

export interface WorCatalogEntry {
  ref: string // "P:<permanent ID>" | "S:<unique reconciled staged reference>"
  product: Record<string, any>
}

export interface WorTaxonomyEntry {
  id: string
  is_leaf: boolean
  name_en: string
  name_ar: string
}

export type WorAction = 'keep' | 'correct' | 'split' | 'exclude' | 'review' | 'promotion_only'
export type WorEvidenceSupport = 'price' | 'quantity' | 'identity' | 'disposition'

export interface WorEvidenceItem {
  path: string
  observation: string
  supports: WorEvidenceSupport[]
}

export interface WorCommercialSnapshot {
  title_en: string
  title_ar: string
  offer_price: number
  original_price: number | null
  price_basis: string
  sale_unit_type: string | null
  promo_mechanic: string | null
  inner_pack_count: number | null
  each_size_value: number | null
  each_size_unit: string | null
  total_content_value: number | null
  total_content_unit: string | null
  retailer_checkout_multibuy_qty: number | null
  factory_bonus_paid_qty: number | null
  factory_bonus_free_qty: number | null
  factory_bonus_extra_value: number | null
  factory_bonus_extra_unit: string | null
  is_indivisible_sale_unit: boolean | null
  is_uniform_size_across_variants: boolean | null
  unit_price_policy: 'derive' | 'suppress'
}

export interface WorIdentityMember {
  ref: string
  quality: 'supported' | 'likely'
  source_parts: string[]
}

export interface WorIdentityBlock {
  scope: 'single' | 'assortment' | 'bundle' | 'unknown'
  coverage: 'complete' | 'partial' | 'unknown'
  category: string
  members: WorIdentityMember[]
}

export interface WorProposedOffer {
  source_parts: string[]
  commercial: WorCommercialSnapshot
  identity: WorIdentityBlock
}

export interface WorNewProduct {
  ref: string
  name_en: string
  name_ar: string
  category: string
  identity_type: 'packaged_product' | 'generic_product' | 'non_grocery_product'
  quality: 'supported' | 'provisional'
  brand_en: string | null
  brand_ar: string | null
  variant_en: string | null
  variant_ar: string | null
  package_form: string | null
  model: string | null
  unbranded: boolean
  size_value: number | null
  size_unit: string | null
  pack_count: number | null
  packaging: string | null
  sale_unit_type: string | null
  attributes: Record<string, any>
}

export interface WorDecision {
  id: string
  revision_sha256: string
  action: WorAction
  reason: string
  evidence: WorEvidenceItem[]
  offers: WorProposedOffer[]
  review_question: string | null
}

export interface WorOutputPayload {
  schema_version: typeof WOR_OUTPUT_SCHEMA_VERSION | typeof WOR_OUTPUT_SCHEMA_VERSION_1_0
  batch_id: string
  recovery_id: string
  input_archive_sha256: string
  snapshot: WorSnapshot
  job_status: 'complete' | 'in_progress' | string
  new_products: WorNewProduct[]
  decisions: WorDecision[]
}

export interface WorExportRecord {
  recoveryId: string
  exportedAt: string
  zipFileName: string
  zipPath: string
  inputArchiveSha256: string
  snapshot: WorSnapshot
  inputSchemaVersion?: typeof WOR_INPUT_SCHEMA_VERSION | typeof WOR_INPUT_SCHEMA_VERSION_1_0
  protocolVersion?: WorSupportedProtocolVersion
  wprSessionDigest?: string | null
  candidateCount: number
  excludedNonItemCount: number
  candidateIds: string[]
  candidateRevisionsById: Record<string, string>
  candidateImagePathsById: Record<string, string[]>
  candidatePartIdsById: Record<string, string[]>
  exportedCatalogRefs: string[]
  status: 'exported' | 'imported' | 'superseded'
  supersededReason?: string | null
}

export interface WorImportRecord {
  importOperationId: string
  recoveryId: string
  fileName: string | null
  inputArchiveSha256: string
  resultSha256: string
  schemaVersion?: typeof WOR_OUTPUT_SCHEMA_VERSION | typeof WOR_OUTPUT_SCHEMA_VERSION_1_0
  outcome: 'accepted' | 'idempotent_replay' | 'rejected'
  errors: string[]
  warnings: string[]
  counts: {
    decisionsTotal: number
    keepCount: number
    correctCount: number
    splitParentsCount: number
    splitChildrenCreatedCount: number
    excludeCount: number
    promotionOnlyCount?: number
    reviewCount: number
    newProductsAcceptedCount: number
    reusedCatalogRefsCount: number
  }
  importedAt: string
}

export interface WorAppliedOfferOverlay {
  batchOfferKey: string
  parentBatchOfferKey?: string | null
  parentSourceOfferId?: string | null
  sourceOfferId: string
  sourceOfferAnchor: string
  sourceParts: string[]
  action: 'keep' | 'correct' | 'split'
  commercial: WorCommercialSnapshot
  identity: WorIdentityBlock
  resolvedTemporaryIdsByRef?: Record<string, string>
}

export interface WorSourceDecisionOverlay {
  candidateId: string
  sourceOfferId: string
  revisionSha256: string
  action: WorAction | 'operator_approved' | 'operator_deferred' | 'operator_discarded'
  reason: string
  reviewQuestion: string | null
  evidence: WorEvidenceItem[]
  supersededBySplit: boolean
  splitChildKeys: string[]
  excluded: boolean
  deferredByOperator: boolean
  promotionOnly?: boolean
  promotionOnlyKind?: 'percentage_only_promotion' | 'undefined_basket_promotion' | null
  promotionOnlyCode?: WorPromotionOnlyReasonCode | null
  promotionOnlyReason?: string | null
  appliedOffer?: WorAppliedOfferOverlay | null
  resolvedAt: string
  resolvedBy: 'wor_v1' | 'operator'
}

export interface WorRecoveryOverlayState {
  schemaVersion: 'wifran.offer_recovery.overlay/1.0'
  batchId: string
  activeRecoveryId: string | null
  resultSha256: string | null
  updatedAt: string
  sourceDecisions: Record<string, WorSourceDecisionOverlay>
  splitChildren: Record<string, WorAppliedOfferOverlay>
  temporaryProducts: Record<string, import('./catalogMatching').TemporaryProductGroup>
  proposals: Record<string, import('./catalogMatching').MatchingProposal>
}

export interface WorPromotionOnlyDispositionEntry {
  batchOfferKey: string
  sourceOfferId: string
  kind: 'percentage_only_promotion' | 'undefined_basket_promotion'
  reason: string
  evidenceSummary: string
  classifiedBy: string
  classifiedAt: string
}

export interface WorLocalOfferAmendmentEntry {
  batchOfferKey: string
  sourceOfferId: string
  temporaryId?: string | null
  titleEn?: string | null
  titleAr?: string | null
  variantOrFlavor?: string | null
  sale_unit_type?: string | null
  inner_pack_count?: number | null
  each_size_value?: number | null
  each_size_unit?: string | null
  total_content_value?: number | null
  total_content_unit?: string | null
  sizeOrWeight?: string | null
  temporaryProductPatch?: {
    productNameEn?: string | null
    productNameAr?: string | null
    variantOrFlavor?: string | null
    eachSizeValue?: number | null
    eachSizeUnit?: string | null
    innerPackCount?: number | null
    saleUnitType?: string | null
  } | null
  reason: string
  verifiedFromCrop: boolean
  updatedAt: string
}

export interface WorLocalCloseoutOverlayState {
  schemaVersion: 'wifran.offer_recovery.local_closeout/1.0'
  batchId: string
  recoveryId?: string | null
  updatedAt: string
  promotionOnlyDispositions: Record<string, WorPromotionOnlyDispositionEntry>
  offerAmendments: Record<string, WorLocalOfferAmendmentEntry>
}

export interface WorRecoverySessionState {
  schemaVersion: 'wifran.offer_recovery.session/1.0'
  batchId: string
  extractionSessionId: string
  databaseContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
  exports: WorExportRecord[]
  imports: WorImportRecord[]
  activeRecoveryId: string | null
  candidateSelectionCount: number
  skippedNoCandidates: boolean
  updatedAt: string
}

export interface WorExportResult {
  exported: boolean
  skippedNoCandidates: boolean
  message: string
  exportRecord: WorExportRecord | null
  session: WorRecoverySessionState
  manifest?: WorInputManifest
  candidates?: WorInputCandidate[]
}

export interface WorImportPreviewResult {
  valid: boolean
  outcome: 'ready_to_import' | 'idempotent_replay' | 'rejected'
  recoveryId: string | null
  errors: string[]
  warnings: string[]
  counts: WorImportRecord['counts']
  candidatePreviews: Array<{
    id: string
    action: WorAction
    titleEn: string | null
    resultingOfferCount: number
    reason: string
    reviewQuestion: string | null
  }>
}

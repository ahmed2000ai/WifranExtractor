/**
 * Pre-Publication Database Duplicate & Diff Reconciler
 * Milestone: WIFRAN-EXTRACTOR-IDENTITY-005J-UAT-FIX-08 (DUP-02A..E)
 *
 * Classifies approved batch offers against the live/isolated target PostgreSQL database into:
 * - new: Not present in target DB
 * - already_published: Exact match by source_offer_id with zero semantic diff -> strict no-op skip
 * - update_candidate: Same source_offer_id with changed commercial/product fields -> itemized diff
 * - duplicate_conflict: Distinct source_offer_id colliding logically with active published offer
 *   (same retailer + product/title + overlapping dates + scope + pack/variant/loyalty)
 */

import type { UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import { computeStableSourceOfferId } from '../../shared/utils/nonCatalogPublicationPolicy'
import {
  normalizeMeasurementUnitCode,
  resolveCheckoutAndBonusQuantities,
  resolveOfferOriginalPriceBasis,
  resolveOfferPriceBasis
} from '../../shared/utils/offerCommercialCalculator'
import {
  normalizeTextForAnchor,
  computeBboxIoU,
  computeBboxCentroidDistance,
  computeTitleTokenSimilarity,
  computeTitleLevenshteinSimilarity
} from '../../shared/utils/sourceIdentityAndDuplicateUtils'
import { formatCalendarDateOnly } from '../../shared/utils/sharedOfferNormalization'
import { hasDistinctProvisionalOrGenericDesignIdentity } from '../../shared/utils/intraBatchOverlapPolicy'
import type { SqlQueryable } from './schemaCompatibilityService'

export type PrePublicationOfferClassification =
  | 'new'
  | 'already_published'
  | 'update_candidate'
  | 'duplicate_conflict'

export interface OfferFieldDiff {
  field: string
  before: unknown
  after: unknown
}

export interface OfferReconciliationEntry {
  batchOfferKey: string
  sourceOfferId: string
  classification: PrePublicationOfferClassification
  existingOfferId: string | null
  existingSourceOfferId: string | null
  existingCatalogMatchStatus: string | null
  reason: string
  fieldDiffs: OfferFieldDiff[]
  isPotentialCrossProductCollision?: boolean
  isAmbiguousIdentity?: boolean
}

export interface PrePublicationReconciliationSummary {
  checkedAt: string
  totalEvaluated: number
  newCount: number
  alreadyPublishedCount: number
  updateCandidateCount: number
  duplicateConflictCount: number
  entries: OfferReconciliationEntry[]
  byBatchOfferKey: Record<string, OfferReconciliationEntry>
}

export interface CandidateOfferSnapshot {
  batchOfferKey: string
  sourceOfferId: string
  rawExtractionRef?: string | null
  sourceDocumentId?: string | null
  sourcePage?: number | null
  sourceBboxNorm?: readonly number[] | null
  brand?: string | null
  variantOrFlavor?: string | null
  productForm?: string | null
  fatContent?: string | null
  assortmentStatus?: string | null
  knownOptions?: string[] | null
  decomposedChildIndex?: number | null
  parentSourceOfferId?: string | null
  sourceOfferAnchor?: string | null
  supermarketId: string
  cityId: string | null
  regionId: string | null
  locationScope: string
  productId: number | null
  temporaryProductId?: string | null
  titleAr: string
  titleEn: string
  offerStartDate: string | null
  offerEndDate: string | null
  offerPrice: number
  originalPrice: number | null
  unitPrice?: number | null
  unitPriceUnit?: string | null
  catalogMatchStatus: string
  saleUnitType: string | null
  innerPackCount: number | null
  retailerCheckoutMultibuyQty?: number | null
  factoryBonusPaidQty?: number | null
  factoryBonusFreeQty?: number | null
  eachSizeValue: number | null
  eachSizeUnit: string | null
  isLoyaltyRequired: boolean
  promoMechanic: string | null
  priceBasis?: string | null
  originalPriceBasis?: string | null
  quantityLimitValue: number | null
}

function normVal(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return formatCalendarDateOnly(v) || ''
  if (typeof v === 'number') return Number.isFinite(v) ? v.toFixed(4).replace(/\.?0+$/, '') : ''
  return String(v).trim()
}

function normNumeric(v: unknown): string {
  if (v === null || v === undefined || v === '') return ''
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(4).replace(/\.?0+$/, '') : ''
}

function normDate(v: unknown): string {
  return formatCalendarDateOnly(v) || ''
}

function datesOverlap(
  aStart: string | null,
  aEnd: string | null,
  bStart: string | null,
  bEnd: string | null
): boolean {
  const s1 = normDate(aStart) || '0000-01-01'
  const e1 = normDate(aEnd) || '9999-12-31'
  const s2 = normDate(bStart) || '0000-01-01'
  const e2 = normDate(bEnd) || '9999-12-31'
  return s1 <= e2 && s2 <= e1
}

export function computeOfferFieldDiffs(
  existingRow: Record<string, any>,
  candidate: CandidateOfferSnapshot
): OfferFieldDiff[] {
  const effectiveCandidateRegionId =
    candidate.locationScope === 'city' &&
    !candidate.regionId &&
    (existingRow.city_id || '') === (candidate.cityId || '') &&
    existingRow.region_id
      ? existingRow.region_id
      : candidate.regionId

  const existingCatStatus = (normVal(existingRow.catalog_match_status) || 'unresolved').toLowerCase()
  const candCatStatus = (normVal(candidate.catalogMatchStatus) || 'unresolved').toLowerCase()
  const hasStoredUnitPrice = Object.prototype.hasOwnProperty.call(existingRow, 'unit_price')
  const hasStoredCatalogMatchStatus = Object.prototype.hasOwnProperty.call(existingRow, 'catalog_match_status')
  const hasStoredProductId =
    Object.prototype.hasOwnProperty.call(existingRow, 'product_id') ||
    Object.prototype.hasOwnProperty.call(existingRow, 'primary_assoc_product_id')
  const existingEffectiveProductId = existingRow.primary_assoc_product_id ?? existingRow.product_id ?? null
  // Provisional ('temporary') proposals carry candidate.productId=null during preflight before TX resolves createdProductMap
  const effectiveCandidateProductId =
    (existingCatStatus === 'candidate_pending_review' || !hasStoredCatalogMatchStatus) &&
    candCatStatus === 'candidate_pending_review' &&
    existingEffectiveProductId != null &&
    candidate.productId == null
      ? existingEffectiveProductId
      : candidate.productId

  const comparisons: Array<[string, unknown, unknown, boolean?]> = [
    ['supermarket_id', existingRow.supermarket_id, candidate.supermarketId],
    ['city_id', existingRow.city_id, candidate.cityId],
    ['region_id', existingRow.region_id, effectiveCandidateRegionId],
    ['location_scope', existingRow.location_scope, candidate.locationScope],
    ...(hasStoredProductId ? [['product_id', existingEffectiveProductId, effectiveCandidateProductId, true] as [string, unknown, unknown, boolean?]] : []),
    ['title_ar', existingRow.title_ar, candidate.titleAr],
    ['title_en', existingRow.title_en, candidate.titleEn],
    ['offer_start_date', normDate(existingRow._offer_start_date_txt ?? existingRow.offer_start_date), normDate(candidate.offerStartDate)],
    ['offer_end_date', normDate(existingRow._offer_end_date_txt ?? existingRow.offer_end_date), normDate(candidate.offerEndDate)],
    ['offer_price', existingRow.offer_price, candidate.offerPrice, true],
    ['original_price', existingRow.original_price, candidate.originalPrice, true],
    ...(hasStoredUnitPrice
      ? [
          ['unit_price', existingRow.unit_price, candidate.unitPrice ?? null, true] as [string, unknown, unknown, boolean?],
          ['unit_price_unit', normalizeMeasurementUnitCode(existingRow.unit_price_unit), normalizeMeasurementUnitCode(candidate.unitPriceUnit ?? null)] as [string, unknown, unknown, boolean?]
        ]
      : []),
    ...(hasStoredCatalogMatchStatus
      ? [['catalog_match_status', (normVal(existingRow.catalog_match_status) || 'unresolved').toLowerCase(), (normVal(candidate.catalogMatchStatus) || 'unresolved').toLowerCase()] as [string, unknown, unknown, boolean?]]
      : []),
    ['sale_unit_type', (normVal(existingRow.sale_unit_type) || '').toLowerCase(), (normVal(candidate.saleUnitType) || '').toLowerCase()],
    ['inner_pack_count', normNumeric(existingRow.inner_pack_count), normNumeric(candidate.innerPackCount), true],
    ['each_size_value', existingRow.each_size_value, candidate.eachSizeValue, true],
    ['each_size_unit', normalizeMeasurementUnitCode(existingRow.each_size_unit), normalizeMeasurementUnitCode(candidate.eachSizeUnit)],
    ['promo_mechanic', (normVal(existingRow.promo_mechanic) || 'price_cut').toLowerCase(), (normVal(candidate.promoMechanic) || 'price_cut').toLowerCase()]
  ]
  if (existingRow.retailer_checkout_multibuy_qty !== undefined) {
    comparisons.push([
      'retailer_checkout_multibuy_qty',
      existingRow.retailer_checkout_multibuy_qty ?? null,
      candidate.retailerCheckoutMultibuyQty ?? null,
      true
    ])
  }
  if (existingRow.factory_bonus_paid_qty !== undefined) {
    comparisons.push([
      'factory_bonus_paid_qty',
      existingRow.factory_bonus_paid_qty ?? null,
      candidate.factoryBonusPaidQty ?? null,
      true
    ])
  }
  if (existingRow.factory_bonus_free_qty !== undefined) {
    comparisons.push([
      'factory_bonus_free_qty',
      existingRow.factory_bonus_free_qty ?? null,
      candidate.factoryBonusFreeQty ?? null,
      true
    ])
  }
  if (existingRow.original_price_basis !== undefined && candidate.originalPriceBasis !== undefined) {
    comparisons.push([
      'original_price_basis',
      (normVal(existingRow.original_price_basis) || '').toLowerCase(),
      (normVal(candidate.originalPriceBasis) || '').toLowerCase()
    ])
  }

  const diffs: OfferFieldDiff[] = []
  for (const [field, before, after, isNum] of comparisons) {
    const bNorm = isNum ? normNumeric(before) : normVal(before)
    const aNorm = isNum ? normNumeric(after) : normVal(after)
    if (bNorm !== aNorm) {
      diffs.push({ field, before: before ?? null, after: after ?? null })
    }
  }
  return diffs
}

function isPlaceholderBrandText(norm: string): boolean {
  if (!norm) return true
  return (
    norm === 'unknown' ||
    norm === 'unknown brand' ||
    norm === 'unbranded' ||
    norm === 'none' ||
    norm === 'assorted' ||
    norm === 'n a' ||
    norm === 'na' ||
    norm === 'علامه غير محدده' ||
    norm === 'علامة غير محددة' ||
    norm === 'غير محدد' ||
    norm === 'بدون علامه' ||
    norm === 'بدون علامة' ||
    norm === 'علامه غير معروفه' ||
    norm === 'علامة غير معروفة'
  )
}

function extractMeaningfulBrandNorm(rawBrand?: string | null): string {
  if (!rawBrand) return ''
  const norm = normalizeTextForAnchor(rawBrand)
  if (!norm || isPlaceholderBrandText(norm)) return ''
  return norm.replace(/\s+/g, '')
}

function normStructuredAttr(raw?: string | null): string {
  if (!raw) return ''
  return normalizeTextForAnchor(raw).replace(/\s+/g, ' ').trim()
}

function normalizeKnownOptionsList(raw: unknown): string[] {
  let list: unknown[] = []
  if (Array.isArray(raw)) {
    list = raw
  } else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) list = parsed
    } catch {
      list = []
    }
  }
  return Array.from(
    new Set(
      list
        .map((item) => normalizeTextForAnchor(typeof item === 'string' ? item : String(item ?? '')))
        .filter(Boolean)
    )
  ).sort()
}

function extractSalientBrand(text?: string | null): string {
  if (!text) return ''
  const norm = normalizeTextForAnchor(text)
  const firstWord = norm.split(' ')[0] || ''
  return firstWord.length >= 3 ? firstWord : ''
}

export function candidateSnapshotToExistingRowLike(
  cand: CandidateOfferSnapshot,
  syntheticId?: string
): Record<string, any> {
  return {
    id: syntheticId || `batch_cand:${cand.batchOfferKey}`,
    source_offer_id: cand.sourceOfferId,
    source_document_id: cand.sourceDocumentId ?? null,
    source_page_number: cand.sourcePage ?? null,
    source_offer_anchor: cand.sourceOfferAnchor ?? null,
    source_item_number: cand.rawExtractionRef ?? null,
    supermarket_id: cand.supermarketId,
    city_id: cand.cityId,
    region_id: cand.regionId,
    location_scope: cand.locationScope,
    product_id: cand.productId,
    temporary_product_id: cand.temporaryProductId ?? null,
    title_en: cand.titleEn,
    title_ar: cand.titleAr,
    offer_start_date: cand.offerStartDate,
    offer_end_date: cand.offerEndDate,
    offer_price: cand.offerPrice,
    original_price: cand.originalPrice,
    sale_unit_type: cand.saleUnitType,
    inner_pack_count: cand.innerPackCount,
    retailer_checkout_multibuy_qty: cand.retailerCheckoutMultibuyQty ?? null,
    factory_bonus_paid_qty: cand.factoryBonusPaidQty ?? null,
    factory_bonus_free_qty: cand.factoryBonusFreeQty ?? null,
    each_size_value: cand.eachSizeValue,
    each_size_unit: cand.eachSizeUnit,
    promo_mechanic: cand.promoMechanic,
    catalog_match_status: cand.catalogMatchStatus,
    brand_candidate_text: cand.brand ?? null,
    variant_or_flavor: cand.variantOrFlavor ?? null,
    product_form: cand.productForm ?? null,
    fat_content: cand.fatContent ?? null,
    known_options: cand.knownOptions ?? [],
    decomposed_child_index: cand.decomposedChildIndex ?? null,
    parent_source_offer_id: cand.parentSourceOfferId ?? null
  }
}

export function hasSecondaryLogicalConflict(
  candidate: CandidateOfferSnapshot,
  row: Record<string, any>
): boolean {
  if (row.source_offer_id && row.source_offer_id === candidate.sourceOfferId) return false
  if ((row.supermarket_id || '') !== (candidate.supermarketId || '')) return false
  if ((row.location_scope || '') !== (candidate.locationScope || '')) return false
  if ((row.city_id || '') !== (candidate.cityId || '')) return false
  if ((row.region_id || '') !== (candidate.regionId || '')) return false
  if (!datesOverlap(row.offer_start_date, row.offer_end_date, candidate.offerStartDate, candidate.offerEndDate)) {
    return false
  }

  // Packaging, sale unit, size, multibuy & factory bonus must all match cleanly
  const candSaleUnit = normalizeMeasurementUnitCode(candidate.saleUnitType) || ''
  const rowSaleUnit = normalizeMeasurementUnitCode(row.sale_unit_type ?? row.prod_sale_unit_type) || ''
  if (
    candSaleUnit &&
    rowSaleUnit &&
    candSaleUnit !== 'unknown' &&
    rowSaleUnit !== 'unknown' &&
    candSaleUnit !== rowSaleUnit
  ) {
    return false
  }

  if (normNumeric(row.inner_pack_count) !== normNumeric(candidate.innerPackCount)) return false
  if (normNumeric(row.each_size_value) !== normNumeric(candidate.eachSizeValue)) return false
  const rowSizeUnit = normalizeMeasurementUnitCode(row.each_size_unit) || (row.each_size_unit || '').toLowerCase().trim()
  const candSizeUnit = normalizeMeasurementUnitCode(candidate.eachSizeUnit) || (candidate.eachSizeUnit || '').toLowerCase().trim()
  if (rowSizeUnit !== candSizeUnit) return false

  const normPromo = (v?: string | null) => (v || 'price_cut').toLowerCase().trim()
  if (normPromo(row.promo_mechanic) !== normPromo(candidate.promoMechanic)) return false

  if (normNumeric(row.retailer_checkout_multibuy_qty) !== normNumeric(candidate.retailerCheckoutMultibuyQty)) {
    return false
  }
  if (normNumeric(row.factory_bonus_paid_qty) !== normNumeric(candidate.factoryBonusPaidQty)) {
    return false
  }
  if (normNumeric(row.factory_bonus_free_qty) !== normNumeric(candidate.factoryBonusFreeQty)) {
    return false
  }

  // Exact verified/provisional catalog product link match
  if (candidate.productId != null && row.product_id != null) {
    return Number(row.product_id) === Number(candidate.productId)
  }

  // Distinct established provisional product identities or generic unlinked captions
  // must never collapse visibly distinct product designs into duplicates.
  if (
    hasDistinctProvisionalOrGenericDesignIdentity({
      candProductId: candidate.productId,
      rowProductId: row.product_id ?? null,
      candTempProductId: candidate.temporaryProductId ?? null,
      rowTempProductId: row.temporary_product_id ?? null,
      candTitle: candidate.titleEn || candidate.titleAr,
      rowTitle: row.title_en || row.title_ar,
      candVariant: candidate.variantOrFlavor,
      rowVariant: row.variant_or_flavor || row.prod_variant
    })
  ) {
    return false
  }

  // Without matching catalog product_id, enforce strict identity equality:
  // Differing brands OR missing brand on only one side must NEVER prove equality.
  const candBrandNorm = extractMeaningfulBrandNorm(candidate.brand)
  const rowBrandCandidates = [
    extractMeaningfulBrandNorm(row.brand_candidate_text),
    extractMeaningfulBrandNorm(row.joined_brand_en),
    extractMeaningfulBrandNorm(row.joined_brand_ar),
    extractMeaningfulBrandNorm(row.prod_brand_name),
    extractMeaningfulBrandNorm(row.joined_brand_key)
  ].filter(Boolean)

  if (candBrandNorm || rowBrandCandidates.length > 0) {
    if (!candBrandNorm || rowBrandCandidates.length === 0) {
      return false
    }
    if (!rowBrandCandidates.some((rb) => rb === candBrandNorm)) {
      return false
    }
  }

  // Distinct variant, flavor, form, fat, or known assortment options must never collide
  if (
    hasContradictoryVariants(
      candidate.titleEn || candidate.titleAr,
      candidate.variantOrFlavor,
      row.title_en || row.title_ar,
      row.variant_or_flavor || row.prod_variant
    )
  ) {
    return false
  }

  const candVar = normStructuredAttr(candidate.variantOrFlavor)
  const rowVar = normStructuredAttr(row.variant_or_flavor || row.prod_variant)
  if (candVar !== rowVar) return false

  const candForm = normStructuredAttr(candidate.productForm)
  const rowForm = normStructuredAttr(row.product_form || row.prod_form)
  if (candForm !== rowForm) return false

  const candFat = normStructuredAttr(candidate.fatContent)
  const rowFat = normStructuredAttr(row.fat_content || row.prod_fat)
  if (candFat !== rowFat) return false

  const candKnownOpts = normalizeKnownOptionsList(candidate.knownOptions)
  const rowKnownOpts = normalizeKnownOptionsList(row.known_options)
  if (candKnownOpts.length !== rowKnownOpts.length || candKnownOpts.some((v, idx) => v !== rowKnownOpts[idx])) {
    return false
  }

  const candTitleNorm = normalizeTextForAnchor(candidate.titleEn || candidate.titleAr)
  const rowTitleNorm = normalizeTextForAnchor(row.title_en || row.title_ar)
  if (candTitleNorm.length < 4 || rowTitleNorm !== candTitleNorm) {
    return false
  }

  // Guard bilingual divergence (e.g. generic English title paired with distinct Arabic variant)
  const candArNorm = normalizeTextForAnchor(candidate.titleAr)
  const rowArNorm = normalizeTextForAnchor(row.title_ar)
  if (candArNorm.length >= 4 && rowArNorm.length >= 4 && candArNorm !== rowArNorm) {
    return false
  }

  return true
}

function hasContradictoryVariants(
  titleA?: string | null,
  varA?: string | null,
  titleB?: string | null,
  varB?: string | null
): boolean {
  const normA = `${normalizeTextForAnchor(titleA)} ${normalizeTextForAnchor(varA)}`
  const normB = `${normalizeTextForAnchor(titleB)} ${normalizeTextForAnchor(varB)}`

  const pairs: Array<[string, string]> = [
    ['full fat', 'low fat'],
    ['full fat', 'skimmed'],
    ['full fat', 'lite'],
    ['corn', 'sunflower'],
    ['corn', 'canola'],
    ['sunflower', 'canola'],
    ['olive', 'corn'],
    ['olive', 'sunflower'],
    ['powder', 'gel'],
    ['powder', 'liquid'],
    ['gold', 'silver'],
    ['white', 'brown'],
    // Dairy / Beverage variants & product types
    ['milk', 'laban'],
    ['milk', 'yogurt'],
    ['milk', 'labneh'],
    ['laban', 'labneh'],
    ['laban', 'yogurt'],
    ['حليب', 'لبن'],
    ['حليب', 'زبادي'],
    ['حليب', 'لبنة'],
    ['لبن', 'لبنة'],
    ['لبن', 'زبادي'],
    // Household & personal care
    ['shampoo', 'conditioner'],
    ['شامبو', 'بلسم'],
    // Fats & oils
    ['oil', 'ghee'],
    ['زيت', 'سمن'],
    ['butter', 'ghee'],
    ['زبدة', 'سمن'],
    ['butter', 'oil'],
    ['زبدة', 'زيت'],
    // Hot drinks
    ['tea', 'coffee'],
    ['شاي', 'قهوة'],
    // Proteins
    ['beef', 'chicken'],
    ['chicken', 'fish'],
    ['beef', 'fish'],
    ['لحم', 'دجاج'],
    ['دجاج', 'سمك'],
    ['لحم', 'سمك'],
    // Seafood
    ['tuna', 'sardine'],
    ['tuna', 'salmon'],
    ['تونة', 'سردين'],
    ['تونة', 'سلمون']
  ]

  for (const [v1, v2] of pairs) {
    const aHas1 = normA.includes(v1)
    const aHas2 = normA.includes(v2)
    const bHas1 = normB.includes(v1)
    const bHas2 = normB.includes(v2)
    if ((aHas1 && bHas2) || (aHas2 && bHas1)) return true
  }
  return false
}

export function evaluateOfferPairwiseMatch(
  cand: CandidateOfferSnapshot,
  existing: Record<string, any>
): {
  isMatch: boolean
  confidence: number
  isPositionalCollision: boolean
  reasons: string[]
} {
  // Retailer must match
  if (existing.supermarket_id && cand.supermarketId && existing.supermarket_id !== cand.supermarketId) {
    return { isMatch: false, confidence: 0, isPositionalCollision: false, reasons: ['Supermarket mismatch'] }
  }

  // Document scope check: if both have explicit docScope, they must match for physical card identity
  const extractDocScope = (docId?: string | null, sourceId?: string | null) => {
    const m = (sourceId || '').match(/^([^:]+):p\d+:/)
    if (m) return m[1]
    return docId || null
  }
  const extractPageNum = (page?: number | null, sourceId?: string | null) => {
    const m = (sourceId || '').match(/:p(\d+):/)
    if (m) return Number(m[1])
    return page != null ? Number(page) : null
  }

  const docC = extractDocScope(cand.sourceDocumentId, cand.sourceOfferId)
  const docE = extractDocScope(existing.source_document_id, existing.source_offer_id)
  if (docC && docE && docC !== docE) {
    return { isMatch: false, confidence: 0, isPositionalCollision: false, reasons: ['Different source document'] }
  }

  // Page must match if both are known
  const candPage = extractPageNum(cand.sourcePage, cand.sourceOfferId)
  const existPage = extractPageNum(existing.source_page_number, existing.source_offer_id)
  if (candPage !== null && existPage !== null && candPage !== existPage) {
    return { isMatch: false, confidence: 0, isPositionalCollision: false, reasons: ['Different leaflet page'] }
  }

  // Brand comparison
  const explicitBrandC = normalizeTextForAnchor(cand.brand)
  const explicitBrandE = normalizeTextForAnchor(existing.brand_candidate_text)
  const brandC = explicitBrandC || extractSalientBrand(cand.titleEn || cand.titleAr)
  const brandE = explicitBrandE || extractSalientBrand(existing.title_en || existing.title_ar)
  const bothBrandsExplicit = explicitBrandC.length >= 3 && explicitBrandE.length >= 3

  const candTitles = ((cand.titleEn || '') + ' ' + (cand.titleAr || '')).toLowerCase()
  const existTitles = ((existing.title_en || '') + ' ' + (existing.title_ar || '')).toLowerCase()
  const titleMentionsBrand = (brandE && candTitles.includes(brandE)) || (brandC && existTitles.includes(brandC))

  const brandsConflict =
    bothBrandsExplicit &&
    brandC !== brandE &&
    !brandC.includes(brandE) &&
    !brandE.includes(brandC) &&
    !titleMentionsBrand

  // Pack comparison
  const packC = cand.innerPackCount != null && cand.innerPackCount > 0 ? Number(cand.innerPackCount) : 1
  const packE = existing.inner_pack_count != null && Number(existing.inner_pack_count) > 0 ? Number(existing.inner_pack_count) : 1
  const packConflict = Math.max(packC, packE) > 1 && packC !== packE

  // Size value & unit comparison
  const sizeValC = cand.eachSizeValue != null ? Number(cand.eachSizeValue) : null
  const sizeValE = existing.each_size_value != null ? Number(existing.each_size_value) : null
  const unitC = (cand.eachSizeUnit || '').toLowerCase().trim()
  const unitE = (existing.each_size_unit || '').toLowerCase().trim()
  let sizeConflict = false
  if (sizeValC !== null && sizeValE !== null && unitC && unitE && unitC === unitE) {
    const diffPct = Math.abs(sizeValC - sizeValE) / Math.max(sizeValC, sizeValE)
    if (diffPct > 0.08) {
      sizeConflict = true
    }
  }

  // Variant comparison
  const variantConflict = hasContradictoryVariants(
    cand.titleEn || cand.titleAr,
    cand.variantOrFlavor,
    existing.title_en || existing.title_ar,
    existing.variant_or_flavor
  )

  // Distinct promotional tier conflict & explicit anchor mismatch
  const normPromo = (p?: string | null) => (p || 'price_cut').toLowerCase().trim()
  const promoC = normPromo(cand.promoMechanic)
  const promoE = normPromo(existing.promo_mechanic)
  const isTierConflict =
    (promoC === 'loyalty_price' && promoE !== 'loyalty_price') ||
    (promoE === 'loyalty_price' && promoC !== 'loyalty_price') ||
    (promoC === 'buy_n_get_m' && promoE !== 'buy_n_get_m') ||
    (promoE === 'buy_n_get_m' && promoC !== 'buy_n_get_m')

  const explicitAnchorMismatch = Boolean(
    cand.sourceOfferAnchor &&
    existing.source_offer_anchor &&
    !cand.sourceOfferAnchor.startsWith('anc_fallback') &&
    !existing.source_offer_anchor.startsWith('anc_fallback') &&
    cand.sourceOfferAnchor !== existing.source_offer_anchor
  )

  if (isTierConflict || explicitAnchorMismatch) {
    return {
      isMatch: false,
      confidence: 0,
      isPositionalCollision: false,
      reasons: [
        isTierConflict ? `Promotional tier mismatch (${promoC} vs ${promoE})` : '',
        explicitAnchorMismatch ? 'Explicit source offer anchor mismatch' : ''
      ].filter(Boolean)
    }
  }

  // Title similarity
  const simEn = computeTitleTokenSimilarity(cand.titleEn, existing.title_en)
  const simAr = computeTitleTokenSimilarity(cand.titleAr, existing.title_ar)
  const levEn = computeTitleLevenshteinSimilarity(cand.titleEn, existing.title_en)
  const maxTitleSim = Math.max(simEn, simAr, levEn * 0.9)

  // Positional collision check
  const idMatches =
    (existing.source_offer_id && existing.source_offer_id === cand.sourceOfferId) ||
    (existing.source_item_number && cand.rawExtractionRef && existing.source_item_number === cand.rawExtractionRef)

  if (idMatches && (brandsConflict || packConflict || sizeConflict || variantConflict || maxTitleSim < 0.28)) {
    return {
      isMatch: false,
      confidence: 0,
      isPositionalCollision: true,
      reasons: ['Positional identifier collision: ID matches existing row but physical product attributes conflict.']
    }
  }

  if (brandsConflict || packConflict || sizeConflict || variantConflict) {
    return {
      isMatch: false,
      confidence: 0,
      isPositionalCollision: false,
      reasons: [
        brandsConflict ? `Brand mismatch ("${brandC}" vs "${brandE}")` : '',
        packConflict ? `Pack count mismatch (${packC} vs ${packE})` : '',
        sizeConflict ? `Size mismatch (${sizeValC}${unitC} vs ${sizeValE}${unitE})` : '',
        variantConflict ? 'Contradictory variant mismatch' : ''
      ].filter(Boolean)
    }
  }

  // Spatial comparison
  let spatialClose = false
  let spatialFar = false
  const existBbox = existing.sourceBboxNorm || existing.source_bbox_norm || existing.bboxNorm
  if (cand.sourceBboxNorm && existBbox) {
    const iou = computeBboxIoU(cand.sourceBboxNorm, existBbox)
    const dist = computeBboxCentroidDistance(cand.sourceBboxNorm, existBbox)
    if (iou >= 0.35 || dist <= 120) {
      spatialClose = true
    } else if (dist > 250 && iou === 0) {
      spatialFar = true
    }
  }

  // Confidence calculation
  let conf = 0
  if (maxTitleSim >= 0.75) conf = 0.80
  else if (maxTitleSim >= 0.50) conf = 0.65
  else if (maxTitleSim >= 0.35) conf = 0.45
  else conf = 0.10

  if (spatialClose) conf += 0.20
  if (spatialFar) conf -= 0.30
  if (bothBrandsExplicit && !brandsConflict) conf += 0.10
  if (cand.productId != null && existing.product_id != null && Number(cand.productId) === Number(existing.product_id)) {
    conf += 0.35
  }
  if (
    cand.sourceOfferAnchor &&
    existing.source_offer_anchor &&
    cand.sourceOfferAnchor === existing.source_offer_anchor &&
    !cand.sourceOfferAnchor.startsWith('anc_fallback')
  ) {
    conf += 0.20
  }
  if (Math.abs(cand.offerPrice - Number(existing.offer_price || 0)) < 0.05) {
    conf += 0.05
  }

  conf = Math.min(0.99, Math.max(0, conf))
  const isMatch = conf >= 0.60 || (conf >= 0.50 && spatialClose && maxTitleSim >= 0.30)

  return {
    isMatch,
    confidence: conf,
    isPositionalCollision: false,
    reasons: []
  }
}

export async function reconcileOffersAgainstDatabase(params: {
  client: SqlQueryable
  candidates: CandidateOfferSnapshot[]
  preloadedTableColsMap?: Map<string, Set<string>>
  intraBatchExistingRows?: Record<string, any>[]
}): Promise<PrePublicationReconciliationSummary> {
  const checkedAt = new Date().toISOString()
  const entries: OfferReconciliationEntry[] = []
  const byBatchOfferKey: Record<string, OfferReconciliationEntry> = {}

  if (params.candidates.length === 0) {
    return {
      checkedAt,
      totalEvaluated: 0,
      newCount: 0,
      alreadyPublishedCount: 0,
      updateCandidateCount: 0,
      duplicateConflictCount: 0,
      entries: [],
      byBatchOfferKey: {}
    }
  }

  let offerCols: Set<string>
  let osCols: Set<string>
  let prodCols: Set<string>
  let brandCols: Set<string>

  if (params.preloadedTableColsMap) {
    offerCols = params.preloadedTableColsMap.get('offers') || new Set<string>()
    osCols = params.preloadedTableColsMap.get('offer_sources') || new Set<string>()
    prodCols = params.preloadedTableColsMap.get('products') || new Set<string>()
    brandCols = params.preloadedTableColsMap.get('brands') || new Set<string>()
  } else {
    const colsRes = await params.client.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [['offers', 'offer_sources', 'products', 'brands']]
    )
    offerCols = new Set(colsRes.rows.filter((r) => r.table_name === 'offers').map((r) => r.column_name))
    osCols = new Set(colsRes.rows.filter((r) => r.table_name === 'offer_sources').map((r) => r.column_name))
    prodCols = new Set(colsRes.rows.filter((r) => r.table_name === 'products').map((r) => r.column_name))
    brandCols = new Set(colsRes.rows.filter((r) => r.table_name === 'brands').map((r) => r.column_name))
  }
  const hasLegacySupermarket = offerCols.has('supermarket_id')
  const hasOverrideCols = offerCols.has('override_location_scope')
  const hasOsScope = osCols.has('location_scope')
  const hasOsOfferDates = osCols.has('offer_start_date') && osCols.has('offer_end_date')
  const hasOsDoc = osCols.has('source_document_id')
  const hasOsCity = osCols.has('city_id')
  const hasOsRegion = osCols.has('region_id')

  const osScopePart = hasOsScope ? 'os.location_scope' : 'NULL::text'
  const oScopePart = offerCols.has('location_scope') ? 'o.location_scope' : 'NULL::text'
  const osCityPart = hasOsCity ? 'os.city_id' : 'NULL::text'
  const oCityPart = offerCols.has('city_id') ? 'o.city_id' : 'NULL::text'
  const osRegionPart = hasOsRegion ? 'os.region_id' : 'NULL::text'
  const oRegionPart = offerCols.has('region_id') ? 'o.region_id' : 'NULL::text'
  const osStartPart = hasOsOfferDates ? 'os.offer_start_date' : osCols.has('valid_from') ? 'os.valid_from' : 'NULL::date'
  const osEndPart = hasOsOfferDates ? 'os.offer_end_date' : osCols.has('valid_to') ? 'os.valid_to' : 'NULL::date'
  const oStartPart = offerCols.has('offer_start_date') ? ', o.offer_start_date' : ''
  const oEndPart = offerCols.has('offer_end_date') ? ', o.offer_end_date' : ''

  const effSupermarketExpr = hasLegacySupermarket && osCols.has('supermarket_id')
    ? 'COALESCE(os.supermarket_id, o.supermarket_id)'
    : hasLegacySupermarket
      ? 'o.supermarket_id'
      : 'os.supermarket_id'
  const effScopeExpr = hasOverrideCols
    ? `COALESCE(o.override_location_scope, ${osScopePart}, ${oScopePart}, 'national')`
    : `COALESCE(${osScopePart}, ${oScopePart}, 'national')`
  const effCityExpr = hasOverrideCols
    ? `CASE WHEN o.override_location_scope IN ('national','region') THEN NULL::text WHEN o.override_location_scope = 'city' THEN o.override_city_id WHEN os.id IS NOT NULL AND ${osScopePart} = 'city' THEN ${osCityPart} ELSE ${oCityPart} END`
    : `COALESCE(${osCityPart}, ${oCityPart})`
  const effRegionExpr = hasOverrideCols
    ? `CASE WHEN o.override_location_scope = 'national' THEN NULL::text WHEN o.override_location_scope IN ('region','city') THEN o.override_region_id WHEN os.id IS NOT NULL AND ${osScopePart} IN ('region','city') THEN ${osRegionPart} ELSE ${oRegionPart} END`
    : `COALESCE(${osRegionPart}, ${oRegionPart})`
  const effStartExpr = hasOverrideCols
    ? `COALESCE(o.override_start_date, ${osStartPart}${oStartPart})::text`
    : `COALESCE(${osStartPart}${oStartPart})::text`
  const effEndExpr = hasOverrideCols
    ? `COALESCE(o.override_end_date, ${osEndPart}${oEndPart})::text`
    : `COALESCE(${osEndPart}${oEndPart})::text`
  const effDocExpr = hasLegacySupermarket && hasOsDoc
    ? 'COALESCE(os.source_document_id, o.source_document_id)'
    : hasOsDoc
      ? 'os.source_document_id'
      : offerCols.has('source_document_id')
        ? 'o.source_document_id'
        : 'NULL::text'

  const optionalOfferCols: string[] = []
  if (offerCols.has('sale_unit_type') || offerCols.size === 0) optionalOfferCols.push('o.sale_unit_type')
  if (offerCols.has('retailer_checkout_multibuy_qty')) optionalOfferCols.push('o.retailer_checkout_multibuy_qty')
  if (offerCols.has('factory_bonus_paid_qty')) optionalOfferCols.push('o.factory_bonus_paid_qty')
  if (offerCols.has('factory_bonus_free_qty')) optionalOfferCols.push('o.factory_bonus_free_qty')
  if (offerCols.has('original_price_basis')) optionalOfferCols.push('o.original_price_basis')
  if (offerCols.has('known_options')) optionalOfferCols.push('o.known_options')
  if (offerCols.has('brand_id')) optionalOfferCols.push('o.brand_id')
  if (offerCols.has('exception_brand_id')) optionalOfferCols.push('o.exception_brand_id')
  if (offerCols.has('exception_category_id')) optionalOfferCols.push('o.exception_category_id')
  if (offerCols.has('catalog_match_status')) optionalOfferCols.push('o.catalog_match_status')
  if (offerCols.has('brand_candidate_text')) optionalOfferCols.push('o.brand_candidate_text')

  const hasOfferProdId = offerCols.size === 0 || offerCols.has('product_id')
  const hasOfferAssocTbl =
    params.preloadedTableColsMap?.has('offer_product_associations') &&
    (params.preloadedTableColsMap.get('offer_product_associations')?.size || 0) > 0
  let useAssocJoin = !hasOfferProdId
  if (!hasOfferProdId && !params.preloadedTableColsMap) {
    try {
      const regRes = await params.client.query<{ reg: string | null }>(
        `SELECT to_regclass('public.offer_product_associations')::text AS reg`
      )
      useAssocJoin = Boolean(regRes.rows?.[0]?.reg)
    } catch {
      useAssocJoin = false
    }
  } else if (!hasOfferProdId && hasOfferAssocTbl) {
    useAssocJoin = true
  }

  const assocProdSelect = hasOfferProdId
    ? 'o.product_id'
    : useAssocJoin
      ? 'opa_pri.product_id'
      : 'NULL::bigint AS product_id'
  const assocJoinSql =
    !hasOfferProdId && useAssocJoin
      ? 'LEFT JOIN public.offer_product_associations opa_pri ON opa_pri.offer_id = o.id AND opa_pri.is_primary = true'
      : ''

  const sourceIds = Array.from(new Set(params.candidates.map((c) => c.sourceOfferId).filter(Boolean)))
  const existingBySourceRes = await params.client.query<Record<string, any>>(
    `SELECT o.*,
            ${!hasOfferProdId && useAssocJoin ? 'opa_pri.product_id, opa_pri.product_id AS primary_assoc_product_id,' : ''}
            ${effSupermarketExpr} AS supermarket_id,
            ${effScopeExpr} AS location_scope,
            ${effCityExpr} AS city_id,
            ${effRegionExpr} AS region_id,
            ${effDocExpr} AS source_document_id,
            ${effStartExpr} AS _offer_start_date_txt,
            ${effEndExpr} AS _offer_end_date_txt,
            ${effStartExpr} AS offer_start_date,
            ${effEndExpr} AS offer_end_date
     FROM public.offers o
     LEFT JOIN public.offer_sources os ON os.id = o.source_id
     ${assocJoinSql}
     WHERE o.source_offer_id = ANY($1::text[])`,
    [sourceIds]
  )

  // Secondary candidate pool: active published/approved offers for participating supermarkets
  const supermarketIds = Array.from(
    new Set(params.candidates.map((c) => c.supermarketId).filter(Boolean))
  )

  const joinBrands =
    brandCols.size > 0 && (offerCols.has('brand_id') || offerCols.has('exception_brand_id') || !hasOfferProdId)
  const brandSelectCols: string[] = []
  if (joinBrands) {
    if (brandCols.has('name_en')) brandSelectCols.push('br.name_en AS joined_brand_en')
    if (brandCols.has('name_ar')) brandSelectCols.push('br.name_ar AS joined_brand_ar')
    if (brandCols.has('normalized_key')) brandSelectCols.push('br.normalized_key AS joined_brand_key')
  }
  const prodSelectCols: string[] = []
  if (prodCols.size > 0) {
    if (prodCols.has('brand_name')) prodSelectCols.push('pr.brand_name AS prod_brand_name')
    if (prodCols.has('variant_or_flavor')) prodSelectCols.push('pr.variant_or_flavor AS prod_variant')
    if (prodCols.has('product_form')) prodSelectCols.push('pr.product_form AS prod_form')
    if (prodCols.has('fat_content')) prodSelectCols.push('pr.fat_content AS prod_fat')
    if (prodCols.has('sale_unit_type')) prodSelectCols.push('pr.sale_unit_type AS prod_sale_unit_type')
  }
  const joinProducts = prodSelectCols.length > 0 && (hasOfferProdId || useAssocJoin)
  const prodJoinOn = hasOfferProdId ? 'pr.id = o.product_id' : 'pr.id = opa_pri.product_id'
  const brandJoinOn = offerCols.has('exception_brand_id')
    ? 'br.id = COALESCE(o.exception_brand_id, pr.brand_id)'
    : offerCols.has('brand_id')
      ? 'br.id = o.brand_id'
      : 'br.id = pr.brand_id'
  const brandSelectPart = brandSelectCols.length > 0 ? `, ${brandSelectCols.join(', ')}` : ''
  const prodSelectPart = prodSelectCols.length > 0 ? `, ${prodSelectCols.join(', ')}` : ''

  const secondaryRes =
    supermarketIds.length > 0
      ? await params.client.query<Record<string, any>>(
          `SELECT o.id, o.source_offer_id,
                  ${effSupermarketExpr} AS supermarket_id,
                  ${effCityExpr} AS city_id,
                  ${effRegionExpr} AS region_id,
                  ${effScopeExpr} AS location_scope,
                  ${assocProdSelect}, o.title_en, o.title_ar,
                  ${effStartExpr} AS offer_start_date,
                  ${effEndExpr} AS offer_end_date,
                  o.offer_price, o.inner_pack_count, o.each_size_value, o.each_size_unit,
                  o.promo_mechanic,
                  ${effDocExpr} AS source_document_id,
                  o.source_page_number, o.source_offer_anchor, o.source_item_number${optionalOfferCols.length > 0 ? `, ${optionalOfferCols.join(', ')}` : ''}${brandSelectPart}${prodSelectPart}
           FROM public.offers o
           LEFT JOIN public.offer_sources os ON os.id = o.source_id
           ${assocJoinSql}
           ${joinProducts ? `LEFT JOIN public.products pr ON ${prodJoinOn}` : ''}
           ${joinBrands ? `LEFT JOIN public.brands br ON ${brandJoinOn}` : ''}
           WHERE ${effSupermarketExpr}::text = ANY($1::text[])
             AND o.status IN ('published', 'approved')`,
          [supermarketIds]
        )
      : { rows: [] }

  // Aggregate candidate pool of existing published rows & index by (supermarket, docScope, page)
  // so pairwise matching only evaluates physically plausible rows while preserving exact pool order.
  const extractDocScopeKey = (docId?: string | null, sourceId?: string | null): string | null => {
    const m = (sourceId || '').match(/^([^:]+):p\d+:/)
    if (m) return m[1]
    return docId || null
  }
  const extractPageNumKey = (page?: number | null, sourceId?: string | null): number | null => {
    const m = (sourceId || '').match(/:p(\d+):/)
    if (m) return Number(m[1])
    return page != null ? Number(page) : null
  }

  const candidatePool: Record<string, any>[] = []
  const seenExistingIds = new Set<string>()
  const poolIndex = new Map<string, Map<string, Map<string, number[]>>>()

  const addToPoolIndex = (rowIdx: number, row: Record<string, any>) => {
    const supKey = row.supermarket_id ? String(row.supermarket_id) : '*'
    const docKey = extractDocScopeKey(row.source_document_id, row.source_offer_id) || '*'
    const pageNum = extractPageNumKey(row.source_page_number, row.source_offer_id)
    const pageKey = pageNum !== null ? String(pageNum) : '*'

    let docMap = poolIndex.get(supKey)
    if (!docMap) {
      docMap = new Map()
      poolIndex.set(supKey, docMap)
    }
    let pageMap = docMap.get(docKey)
    if (!pageMap) {
      pageMap = new Map()
      docMap.set(docKey, pageMap)
    }
    let list = pageMap.get(pageKey)
    if (!list) {
      list = []
      pageMap.set(pageKey, list)
    }
    list.push(rowIdx)
  }

  const addRowToPool = (row: Record<string, any>) => {
    const idStr = String(row.id || row.source_offer_id)
    if (!seenExistingIds.has(idStr)) {
      seenExistingIds.add(idStr)
      const rowIdx = candidatePool.length
      candidatePool.push(row)
      addToPoolIndex(rowIdx, row)
    }
  }

  for (const row of existingBySourceRes.rows) {
    addRowToPool(row)
  }
  for (const row of secondaryRes.rows) {
    addRowToPool(row)
  }

  const collectMatchingPoolIndices = (cand: CandidateOfferSnapshot): number[] => {
    if (candidatePool.length === 0) return []
    const candSup = cand.supermarketId ? String(cand.supermarketId) : null
    const candDoc = extractDocScopeKey(cand.sourceDocumentId, cand.sourceOfferId)
    const candPage = extractPageNumKey(cand.sourcePage, cand.sourceOfferId)

    const matched: number[] = []
    const supKeys = candSup ? [candSup, '*'] : Array.from(poolIndex.keys())
    for (const sKey of supKeys) {
      const docMap = poolIndex.get(sKey)
      if (!docMap) continue
      const docKeys = candDoc ? [candDoc, '*'] : Array.from(docMap.keys())
      for (const dKey of docKeys) {
        const pageMap = docMap.get(dKey)
        if (!pageMap) continue
        const pageKeys = candPage !== null ? [String(candPage), '*'] : Array.from(pageMap.keys())
        for (const pKey of pageKeys) {
          const list = pageMap.get(pKey)
          if (list) {
            for (let i = 0; i < list.length; i++) matched.push(list[i])
          }
        }
      }
    }
    if (matched.length > 1) matched.sort((a, b) => a - b)
    return matched
  }

  // 1. Evaluate all pairwise candidate matches
  interface MatchEdge {
    candidateIndex: number
    candidateKey: string
    existingRow: Record<string, any>
    confidence: number
  }

  const validEdges: MatchEdge[] = []
  const positionalCollisionCandidateIndices = new Set<number>()

  for (let cIdx = 0; cIdx < params.candidates.length; cIdx++) {
    const cand = params.candidates[cIdx]
    const matchedIndices = collectMatchingPoolIndices(cand)
    for (let mIdx = 0; mIdx < matchedIndices.length; mIdx++) {
      const existRow = candidatePool[matchedIndices[mIdx]]
      const evalRes = evaluateOfferPairwiseMatch(cand, existRow)
      if (evalRes.isPositionalCollision) {
        positionalCollisionCandidateIndices.add(cIdx)
      } else if (evalRes.isMatch) {
        validEdges.push({
          candidateIndex: cIdx,
          candidateKey: cand.batchOfferKey,
          existingRow: existRow,
          confidence: evalRes.confidence
        })
      }
    }
  }

  // 2. Ambiguity & Competition detection
  const candidatesPerExisting = new Map<string, Array<{ cIdx: number; candKey: string; score: number; existingSourceOfferId: string }>>()
  for (const edge of validEdges) {
    const eId = String(edge.existingRow.id || edge.existingRow.source_offer_id)
    if (!candidatesPerExisting.has(eId)) candidatesPerExisting.set(eId, [])
    candidatesPerExisting.get(eId)!.push({
      cIdx: edge.candidateIndex,
      candKey: edge.candidateKey,
      score: edge.confidence,
      existingSourceOfferId: String(edge.existingRow.source_offer_id || '')
    })
  }

  const ambiguousCandidateIndices = new Set<number>()
  for (const claims of candidatesPerExisting.values()) {
    if (claims.length >= 2) {
      // If one candidate has an exact source_offer_id match to this existing row, it is the genuine owner of this physical row
      const exactMatch = claims.find((cl) => cl.existingSourceOfferId && params.candidates[cl.cIdx].sourceOfferId === cl.existingSourceOfferId)
      if (exactMatch) {
        // The other claims are cross-document / logical duplicates, NOT ambiguous competitors for this physical offer identity
        continue
      }
      claims.sort((a, b) => b.score - a.score)
      if (Math.abs(claims[0].score - claims[1].score) < 0.10) {
        for (const cl of claims) ambiguousCandidateIndices.add(cl.cIdx)
      }
    }
  }

  const existingPerCandidate = new Map<number, Array<{ eId: string; score: number }>>()
  for (const edge of validEdges) {
    const eId = String(edge.existingRow.id || edge.existingRow.source_offer_id)
    if (!existingPerCandidate.has(edge.candidateIndex)) existingPerCandidate.set(edge.candidateIndex, [])
    existingPerCandidate.get(edge.candidateIndex)!.push({ eId, score: edge.confidence })
  }
  for (const [cIdx, matches] of existingPerCandidate.entries()) {
    if (matches.length >= 2) {
      matches.sort((a, b) => b.score - a.score)
      if (Math.abs(matches[0].score - matches[1].score) < 0.10) {
        ambiguousCandidateIndices.add(cIdx)
      }
    }
  }

  // 3. Sort edges deterministically
  validEdges.sort((a, b) => {
    // Exact source_offer_id matches always take precedence over non-exact matches
    const aIsExact = params.candidates[a.candidateIndex].sourceOfferId === String(a.existingRow.source_offer_id || '')
    const bIsExact = params.candidates[b.candidateIndex].sourceOfferId === String(b.existingRow.source_offer_id || '')
    if (aIsExact && !bIsExact) return -1
    if (!aIsExact && bIsExact) return 1
    if (b.confidence !== a.confidence) return b.confidence - a.confidence
    if (a.candidateKey !== b.candidateKey) return a.candidateKey.localeCompare(b.candidateKey)
    return String(a.existingRow.id || a.existingRow.source_offer_id).localeCompare(String(b.existingRow.id || b.existingRow.source_offer_id))
  })

  // 4. One-to-one greedy assignment
  const assignedCandidateMap = new Map<number, Record<string, any>>()
  const assignedExistingIdSet = new Set<string>()

  for (const edge of validEdges) {
    if (ambiguousCandidateIndices.has(edge.candidateIndex)) continue
    const eId = String(edge.existingRow.id || edge.existingRow.source_offer_id)
    if (assignedCandidateMap.has(edge.candidateIndex)) continue
    if (assignedExistingIdSet.has(eId)) continue

    assignedCandidateMap.set(edge.candidateIndex, edge.existingRow)
    assignedExistingIdSet.add(eId)
  }

  let newCount = 0
  let alreadyPublishedCount = 0
  let updateCandidateCount = 0
  let duplicateConflictCount = 0

  const createSecondaryBucketIndex = (initialRows: Record<string, any>[]) => {
    type IndexedRow = { orderIdx: number; row: Record<string, any> }
    const byProduct = new Map<string, IndexedRow[]>()
    const byTitleAll = new Map<string, IndexedRow[]>()
    const byTitleUnlinked = new Map<string, IndexedRow[]>()
    let nextOrderIdx = 0

    const scopeOf = (sup?: string | null, loc?: string | null, city?: string | null, region?: string | null) =>
      `${sup || ''}\x00${loc || ''}\x00${city || ''}\x00${region || ''}`

    const add = (row: Record<string, any>) => {
      const entry: IndexedRow = { orderIdx: nextOrderIdx++, row }
      const scope = scopeOf(row.supermarket_id, row.location_scope, row.city_id, row.region_id)
      const hasProdId = row.product_id != null
      if (hasProdId) {
        const pKey = `${scope}\x00${Number(row.product_id)}`
        let list = byProduct.get(pKey)
        if (!list) {
          list = []
          byProduct.set(pKey, list)
        }
        list.push(entry)
      }
      const titleNorm = normalizeTextForAnchor(row.title_en || row.title_ar)
      if (titleNorm.length >= 4) {
        const tKey = `${scope}\x00${titleNorm}`
        let listAll = byTitleAll.get(tKey)
        if (!listAll) {
          listAll = []
          byTitleAll.set(tKey, listAll)
        }
        listAll.push(entry)
        if (!hasProdId) {
          let listUnlinked = byTitleUnlinked.get(tKey)
          if (!listUnlinked) {
            listUnlinked = []
            byTitleUnlinked.set(tKey, listUnlinked)
          }
          listUnlinked.push(entry)
        }
      }
    }

    for (const r of initialRows) add(r)

    const findFirstConflict = (candidate: CandidateOfferSnapshot): Record<string, any> | undefined => {
      const scope = scopeOf(candidate.supermarketId, candidate.locationScope, candidate.cityId, candidate.regionId)
      const candTitleNorm = normalizeTextForAnchor(candidate.titleEn || candidate.titleAr)
      if (candidate.productId != null) {
        const pList = byProduct.get(`${scope}\x00${Number(candidate.productId)}`)
        const tList = candTitleNorm.length >= 4 ? byTitleUnlinked.get(`${scope}\x00${candTitleNorm}`) : undefined
        let best: IndexedRow | undefined
        if (pList) {
          for (let i = 0; i < pList.length; i++) {
            const item = pList[i]
            if (hasSecondaryLogicalConflict(candidate, item.row)) {
              best = item
              break
            }
          }
        }
        if (tList) {
          for (let i = 0; i < tList.length; i++) {
            const item = tList[i]
            if (best && item.orderIdx >= best.orderIdx) break
            if (hasSecondaryLogicalConflict(candidate, item.row)) {
              best = item
              break
            }
          }
        }
        return best?.row
      }
      if (candTitleNorm.length < 4) return undefined
      const tList = byTitleAll.get(`${scope}\x00${candTitleNorm}`)
      if (!tList) return undefined
      for (let i = 0; i < tList.length; i++) {
        if (hasSecondaryLogicalConflict(candidate, tList[i].row)) {
          return tList[i].row
        }
      }
      return undefined
    }

    return { add, findFirstConflict }
  }

  const secondaryDbIndex = createSecondaryBucketIndex(secondaryRes.rows)
  const intraBatchIndex = createSecondaryBucketIndex(params.intraBatchExistingRows || [])

  for (let cIdx = 0; cIdx < params.candidates.length; cIdx++) {
    const candidate = params.candidates[cIdx]

    // 1. One-to-one matched candidate
    if (assignedCandidateMap.has(cIdx)) {
      const exactMatch = assignedCandidateMap.get(cIdx)!
      const diffs = computeOfferFieldDiffs(exactMatch, candidate)
      const protectedVerified =
        candidate.productId == null &&
        exactMatch.catalog_match_status === 'verified_linked' &&
        exactMatch.product_id != null

      if (diffs.length === 0 || protectedVerified) {
        const entry: OfferReconciliationEntry = {
          batchOfferKey: candidate.batchOfferKey,
          sourceOfferId: candidate.sourceOfferId,
          classification: 'already_published',
          existingOfferId: String(exactMatch.id),
          existingSourceOfferId: String(exactMatch.source_offer_id),
          existingCatalogMatchStatus: exactMatch.catalog_match_status || null,
          reason: protectedVerified
            ? 'Already verified-linked in target database; protected from non-catalog downgrade.'
            : 'Identical physical offer already published (one-to-one spatial-semantic match, no-op skip).',
          fieldDiffs: []
        }
        alreadyPublishedCount++
        entries.push(entry)
        byBatchOfferKey[candidate.batchOfferKey] = entry
      } else {
        const entry: OfferReconciliationEntry = {
          batchOfferKey: candidate.batchOfferKey,
          sourceOfferId: candidate.sourceOfferId,
          classification: 'update_candidate',
          existingOfferId: String(exactMatch.id),
          existingSourceOfferId: String(exactMatch.source_offer_id),
          existingCatalogMatchStatus: exactMatch.catalog_match_status || null,
          reason: `Existing physical offer matched on page with changed commercial/product attributes (${diffs.map((d) => d.field).join(', ')}).`,
          fieldDiffs: diffs,
          isPotentialCrossProductCollision: false
        }
        updateCandidateCount++
        entries.push(entry)
        byBatchOfferKey[candidate.batchOfferKey] = entry
        intraBatchIndex.add(candidateSnapshotToExistingRowLike(candidate))
      }
      continue
    }

    // 2. Ambiguous / Competing candidate
    if (ambiguousCandidateIndices.has(cIdx)) {
      const bestMatch = existingPerCandidate.get(cIdx)?.[0]
      const bestRow = bestMatch ? candidatePool.find((r) => String(r.id || r.source_offer_id) === bestMatch.eId) : null
      const diffs = bestRow ? computeOfferFieldDiffs(bestRow, candidate) : []
      const entry: OfferReconciliationEntry = {
        batchOfferKey: candidate.batchOfferKey,
        sourceOfferId: candidate.sourceOfferId,
        classification: 'update_candidate',
        existingOfferId: bestRow ? String(bestRow.id) : null,
        existingSourceOfferId: bestRow ? String(bestRow.source_offer_id) : null,
        existingCatalogMatchStatus: bestRow?.catalog_match_status || null,
        reason: 'AMBIGUOUS IDENTITY: Multiple candidates or published offers match within confidence threshold. Explicit operator verification required.',
        fieldDiffs: diffs,
        isPotentialCrossProductCollision: true,
        isAmbiguousIdentity: true
      }
      updateCandidateCount++
      entries.push(entry)
      byBatchOfferKey[candidate.batchOfferKey] = entry
      continue
    }

    // 3. Tier 3: Secondary Logical Conflict check (cross-document DB + intra-batch symmetry)
    const logicalConflict =
      secondaryDbIndex.findFirstConflict(candidate) ||
      intraBatchIndex.findFirstConflict(candidate)

    if (logicalConflict) {
      const isIntraBatch = String(logicalConflict.id || '').startsWith('batch_cand:')
      const diffs = computeOfferFieldDiffs(logicalConflict, candidate)
      const entry: OfferReconciliationEntry = {
        batchOfferKey: candidate.batchOfferKey,
        sourceOfferId: candidate.sourceOfferId,
        classification: 'duplicate_conflict',
        existingOfferId: isIntraBatch ? null : String(logicalConflict.id),
        existingSourceOfferId: logicalConflict.source_offer_id || null,
        existingCatalogMatchStatus: logicalConflict.catalog_match_status || null,
        reason: isIntraBatch
          ? `Intra-batch logical duplicate conflicts with earlier candidate in the same batch (${logicalConflict.source_offer_id || logicalConflict.id}).`
          : `Active offer already exists in target database for same retailer/item/validity/scope (${logicalConflict.source_offer_id || logicalConflict.id}).`,
        fieldDiffs: diffs
      }
      duplicateConflictCount++
      entries.push(entry)
      byBatchOfferKey[candidate.batchOfferKey] = entry
      continue
    }

    // 4. Safe Genuinely New Offer
    const isPositionalRejected = positionalCollisionCandidateIndices.has(cIdx)
    const entry: OfferReconciliationEntry = {
      batchOfferKey: candidate.batchOfferKey,
      sourceOfferId: candidate.sourceOfferId,
      classification: 'new',
      existingOfferId: null,
      existingSourceOfferId: null,
      existingCatalogMatchStatus: null,
      reason: isPositionalRejected
        ? 'Positional ID collision safely rejected; remaining page candidates evaluated. Unresolved identity uncertainty requires operator verification before publication.'
        : 'New offer not yet present in target database.',
      fieldDiffs: [],
      isPotentialCrossProductCollision: isPositionalRejected,
      isAmbiguousIdentity: isPositionalRejected
    }
    newCount++
    entries.push(entry)
    byBatchOfferKey[candidate.batchOfferKey] = entry
    intraBatchIndex.add(candidateSnapshotToExistingRowLike(candidate))
  }

  return {
    checkedAt,
    totalEvaluated: params.candidates.length,
    newCount,
    alreadyPublishedCount,
    updateCandidateCount,
    duplicateConflictCount,
    entries,
    byBatchOfferKey
  }
}

export function buildCandidateSnapshotFromUnifiedOffer(
  offer: UnifiedBatchOffer,
  resolvedProductId: number | null,
  resolvedUnitPrice: { unitPrice: number | null; unitPriceUnit: string | null },
  catalogMatchStatus: string,
  extra?: {
    saleUnitType?: string | null
    innerPackCount?: number | null
    eachSizeValue?: number | null
    eachSizeUnit?: string | null
    isLoyaltyRequired?: boolean
    promoMechanic?: string | null
    quantityLimitValue?: number | null
    temporaryProductId?: string | null
  }
): CandidateOfferSnapshot {
  const sourceOfferId = computeStableSourceOfferId(offer)
  const { retailerCheckoutMultibuyQty, factoryBonusPaidQty, factoryBonusFreeQty } =
    resolveCheckoutAndBonusQuantities(offer as any)
  return {
    batchOfferKey: offer.batchOfferKey,
    sourceOfferId,
    rawExtractionRef: offer.sourceOfferId || null,
    sourceDocumentId: (offer as any).sourceDocumentId || null,
    sourcePage: offer.sourcePage ?? null,
    sourceBboxNorm: (offer as any).sourceBboxNorm ?? null,
    brand: offer.brand || (offer as any).brandEn || (offer as any).brandAr || null,
    variantOrFlavor: offer.variantOrFlavor || null,
    productForm: (offer as any).productForm || (offer.canonical as any)?.product?.product_form || null,
    fatContent: (offer as any).fatContent || null,
    assortmentStatus: offer.assortment_status ?? null,
    knownOptions: Array.isArray((offer as any).known_options) ? (offer as any).known_options : null,
    decomposedChildIndex: offer.decomposedChildIndex ?? null,
    parentSourceOfferId: (offer as any).parentSourceOfferId ?? null,
    sourceOfferAnchor: (offer as any).sourceOfferAnchor || null,
    supermarketId: offer.supermarketId || '',
    cityId: offer.cityId || null,
    regionId: offer.regionId || null,
    locationScope: offer.locationScope || 'national',
    productId: resolvedProductId,
    temporaryProductId: extra?.temporaryProductId ?? null,
    titleAr: offer.titleAr || '',
    titleEn: offer.titleEn || '',
    offerStartDate: offer.offerStartDate || null,
    offerEndDate: offer.offerEndDate || null,
    offerPrice: offer.promoPrice ?? 0,
    originalPrice: offer.originalPrice ?? null,
    unitPrice: resolvedUnitPrice.unitPrice ?? null,
    unitPriceUnit: normalizeMeasurementUnitCode(resolvedUnitPrice.unitPriceUnit ?? null),
    catalogMatchStatus,
    saleUnitType: extra && 'saleUnitType' in extra ? (extra.saleUnitType ?? null) : (offer.sale_unit_type ?? null),
    innerPackCount: extra && 'innerPackCount' in extra ? (extra.innerPackCount ?? null) : (offer.inner_pack_count ?? null),
    retailerCheckoutMultibuyQty,
    factoryBonusPaidQty,
    factoryBonusFreeQty,
    eachSizeValue: extra && 'eachSizeValue' in extra ? (extra.eachSizeValue ?? null) : (offer.each_size_value ?? null),
    eachSizeUnit: normalizeMeasurementUnitCode(
      extra && 'eachSizeUnit' in extra ? (extra.eachSizeUnit ?? null) : (offer.each_size_unit ?? null)
    ),
    isLoyaltyRequired: Boolean(extra?.isLoyaltyRequired),
    promoMechanic:
      extra && 'promoMechanic' in extra
        ? (extra.promoMechanic ?? 'price_cut')
        : (offer.promotion_mechanic || (offer as any).promo_mechanic || (offer as any).promoMechanic || 'price_cut'),
    priceBasis: resolveOfferPriceBasis(offer as any),
    originalPriceBasis: resolveOfferOriginalPriceBasis(offer as any),
    quantityLimitValue: extra && 'quantityLimitValue' in extra ? (extra.quantityLimitValue ?? null) : (offer.customer_limit ?? null)
  }
}

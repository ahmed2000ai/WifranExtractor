/**
 * Authoritative Shared Commercial Quantity, Dimension & Unit Normalization
 *
 * Single source of truth invoked cleanly by:
 *   - Hybrid V3 ingestion (`hybridV3BatchProcessor.ts`)
 *   - Deterministic recovery (`exceptionRecoveryService.ts`)
 *   - Unified offer loading (`batchOrchestrationService.ts`)
 *   - Brand grouping & temp products (`brandGroupingService.ts`)
 *   - Publication preflight & commit validation (`catalogPublicationService.ts`)
 */

import { canonicalizeUnit, detectItemDomainFromTitle, normalizeArabicNumerals } from './priceAndUnitNormalizer'
import { normalizeMeasurement, parseAdditiveBonusExpression } from './unitEquivalence'

export interface SharedQuantityMutationRecord {
  field: string
  previousValue: any
  newValue: any
  reason: string
}

export interface SharedOfferNormalizationResult<T extends Record<string, any> = Record<string, any>> {
  normalizedOffer: T
  mutations: SharedQuantityMutationRecord[]
  rulesApplied: string[]
}

const COOKWARE_SET_REGEX =
  /\b(?:cookware|pot|pots|pan|frypan|casserole|baking\s*dish|kitchen\s*tools?|hot\s*pot|tableware|dinner\s*set)\b|طقم\s*(?:قدور|أواني|سكاكين|مقلاة)|حافظة\s*طعام|صينية\s*فرن/i

const EXPLICIT_TOTAL_BOX_WEIGHT_REGEX =
  /\b(?:total\s*net|net\s*wt|net\s*weight|total\s*weight|box\s*weight|total\s*content)\b|الوزن\s*الصافي|إجمالي\s*(?:الوزن|المحتوى)?/i

const MULTI_ROLL_WIDTH_LENGTH_REGEX =
  /^(\d+)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(m|meter|meters|cm|mm|متر|سم)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|ملم|سم)?$/i

const METER_BONUS_OR_SINGLE_REGEX =
  /(?:^|\b)(\d+(?:\.\d+)?)\s*(?:m|meter|meters|متر)(?:\s*\+\s*(\d+(?:\.\d+)?)\s*(?:m|meter|meters|متر))?(?:\s*(?:free|مجانا|مجاناً))?(?:$|\b)/i

/**
 * Formats SQL DATE / ISO date values as a calendar YYYY-MM-DD string without local-timezone day shifts.
 * node-postgres returns SQL DATE columns as local-midnight Date objects, so calling .toISOString() directly
 * in UTC+ timezones (e.g., Asia/Riyadh UTC+03) shifts dates backward by one calendar day.
 */
/** Returns current Saudi Arabia (Asia/Riyadh) calendar date as YYYY-MM-DD without UTC day-shift. */
export function getCurrentRiyadhDateIso(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })
}

export function formatCalendarDateOnly(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null
    if (v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0) {
      const y = v.getFullYear()
      const m = String(v.getMonth() + 1).padStart(2, '0')
      const d = String(v.getDate()).padStart(2, '0')
      return `${y}-${m}-${d}`
    }
    if (v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0) {
      return v.toISOString().slice(0, 10)
    }
    return v.toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })
  }
  const s = String(v).trim()
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}T.*Z$/i.test(s)) {
    return new Date(s).toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })
  }
  return s.length >= 10 ? s.slice(0, 10) : s
}

/**
 * Identifies decomposed child offers so parent-card quantities are never copied over child-specific sizes.
 */
export function isDecomposedChildOffer(item: Record<string, any> | null | undefined): boolean {
  if (!item) return false
  const srcId = String(item.sourceOfferId || item.id || '')
  const parentId = item.parentSourceOfferId ? String(item.parentSourceOfferId) : ''
  return Boolean(
    (parentId && srcId && parentId !== srcId) ||
    item.decomposedChildIndex != null ||
    (typeof item.decomposedChildrenCount === 'number' && item.decomposedChildrenCount > 1) ||
    srcId.includes('::')
  )
}

/**
 * Evaluates structural (non-brand) evidence proving that an advertised weight matches a single box's total net weight
 * rather than an N x M per-pack weight. Brand names alone must never trigger total-box division.
 */
export function hasExplicitTotalBoxWeightEvidence(params: {
  titleOnlyText: string
  rawSizeText: string
  rawBadgeText: string
  multiWeight: number
  packCount: number
  titleHasMultipackNotation: boolean
  rawHasExplicitPerUnitEvidence: boolean
  evidenceConflicts?: unknown[]
  retailerCheckoutMultibuyQty?: unknown
}): boolean {
  const {
    titleOnlyText,
    rawSizeText,
    rawBadgeText,
    multiWeight,
    packCount,
    titleHasMultipackNotation,
    rawHasExplicitPerUnitEvidence,
    evidenceConflicts = [],
    retailerCheckoutMultibuyQty = null
  } = params
  if (titleHasMultipackNotation || rawHasExplicitPerUnitEvidence || packCount <= 1) {
    return false
  }
  if (EXPLICIT_TOTAL_BOX_WEIGHT_REGEX.test(titleOnlyText) || EXPLICIT_TOTAL_BOX_WEIGHT_REGEX.test(rawSizeText)) {
    return true
  }
  // Structural conflict signal: card prints single net size (e.g. "540gm", no "NxM") with single-unit badge
  // and PROMO_QTY_VS_MFG_PACK_CONFLICT against internal pack count.
  const normRawSize = normalizeArabicNumerals(rawSizeText || '').trim()
  const singleSizeMatch = normRawSize.match(/^(\d+(?:\.\d+)?)\s*(g|gm|gms|gram|grams|kg|ml|l|ltr|جم|جرام|كجم|مل|لتر)$/i)
  const rawSizeMatchesSingleWeight = Boolean(singleSizeMatch && Math.abs(parseFloat(singleSizeMatch[1]) - multiWeight) < 0.01)
  const hasPackVsPromoConflict = Array.isArray(evidenceConflicts) &&
    evidenceConflicts.some((c) => String(c) === 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
  const hasSingleUnitBadge = !rawBadgeText || /\bEACH\b|للحبة|للعبوة|for\s*1\b/i.test(rawBadgeText)
  return Boolean(
    rawSizeMatchesSingleWeight &&
    hasPackVsPromoConflict &&
    hasSingleUnitBadge &&
    retailerCheckoutMultibuyQty == null
  )
}

/**
 * Clears ONLY the specified quantity-resolution codes and removes composite FACT_OR_PROMO_CONFLICT
 * strictly when zero unrelated factual conflicts remain.
 */
export function clearResolvedQuantityConflictCodes(
  reasons: unknown[],
  resolvedCodes: string[],
  remainingConflictSources: unknown[] = []
): string[] {
  const resolvedSet = new Set(resolvedCodes)
  const nonPackFactualConflicts = new Set(
    [...reasons, ...remainingConflictSources]
      .map(String)
      .filter(
        (c) =>
          c &&
          !resolvedSet.has(c) &&
          c !== 'FACT_OR_PROMO_CONFLICT' &&
          c !== 'V3_PARENT_OFFER_QUARANTINED' &&
          c !== 'SINGLE_DAY_OFFER_EXCEPTION' &&
          c !== 'MISSING_CRITICAL_IDENTITY_ATTRIBUTES' &&
          /CONFLICT|MISMATCH|ASSORTMENT|CONTRADICT|AMBIGUITY|INCOMPLETE_VISIBLE|WEIGHT_RANGE|GIFT/i.test(c)
      )
  )
  const hasUnrelatedFactualConflict = nonPackFactualConflicts.size > 0
  return reasons
    .map(String)
    .filter((r) => {
      if (resolvedSet.has(r)) return false
      if (r === 'FACT_OR_PROMO_CONFLICT') return hasUnrelatedFactualConflict
      if (r === 'V3_PARENT_OFFER_QUARANTINED') return hasUnrelatedFactualConflict
      return true
    })
}

/**
 * Resolves the authoritative measurement unit code cleanly so Offer and TemporaryProductGroup
 * always share identical canonical units (never asymmetrically fabricating 'roll' on TempGroup alone).
 */
export function resolveAuthoritativeEachUnit(params: {
  eachSizeValue: number | null | undefined
  eachSizeUnit: string | null | undefined
  rawSizeText?: string | null
  sizeOrWeight?: string | null
  titleEn?: string | null
  titleAr?: string | null
}): string | null {
  const { eachSizeValue, eachSizeUnit, rawSizeText, sizeOrWeight } = params
  if (eachSizeUnit) {
    const canon = canonicalizeUnit(eachSizeUnit)
    if (canon) return canon
  }

  // Never infer 'roll'/'sheet' when raw size evidence actually encodes a physical length dimension (e.g. "3x30mx300mm")
  const sizeHint = normalizeArabicNumerals(`${rawSizeText || ''} ${sizeOrWeight || ''}`).trim()
  if (eachSizeValue !== null && eachSizeValue !== undefined) {
    const rollDim = MULTI_ROLL_WIDTH_LENGTH_REGEX.exec(sizeHint)
    if (rollDim) {
      return canonicalizeUnit(rollDim[3]) || 'm'
    }
    const meterOnly = METER_BONUS_OR_SINGLE_REGEX.exec(sizeHint)
    if (meterOnly && !/\b\d+\s*(?:ml|mm)\b/i.test(sizeHint)) {
      return 'm'
    }
  }

  return null
}

function getRawV3Card(item: Record<string, any>): Record<string, any> | null {
  return (item.canonical?.reconciled_v3 as Record<string, any> | undefined) ||
    ((item as any).reconciled as Record<string, any> | undefined) ||
    null
}

/**
 * Deterministically normalizes an offer's quantity, pack count, physical dimensions,
 * weighed-per-kg basis, cookware set component semantics, and unambiguous additive bonuses
 * without modifying operator-edited offers.
 */
export function applyAuthoritativeOfferNormalization<T extends Record<string, any>>(item: T): SharedOfferNormalizationResult<T> {
  if (!item || item.isOperatorModified || item.operatorEdited) {
    return { normalizedOffer: item, mutations: [], rulesApplied: [] }
  }

  const out: Record<string, any> = JSON.parse(JSON.stringify(item))
  const mutations: SharedQuantityMutationRecord[] = []
  const rulesApplied: string[] = []

  const record = (field: string, previousValue: any, newValue: any, reason: string) => {
    if (JSON.stringify(previousValue) !== JSON.stringify(newValue)) {
      mutations.push({ field, previousValue, newValue, reason })
    }
  }

  const isDecomposedChild = isDecomposedChildOffer(out)
  const v3 = getRawV3Card(out)
  const rawTextObj = v3?.source_card?.raw_text || {}
  const subItemIdx = typeof out.decomposedChildIndex === 'number' ? out.decomposedChildIndex : 0
  const childSubItem = Array.isArray(v3?.sub_items) ? v3.sub_items[subItemIdx] : null
  const rawSizeText = isDecomposedChild
    ? normalizeArabicNumerals(String(out.sizeOrWeight || '')).trim()
    : normalizeArabicNumerals(String(rawTextObj.size_text || '')).trim()
  const rawBadge = isDecomposedChild ? '' : normalizeArabicNumerals(String(rawTextObj.promo_badge_text || '')).trim()
  const titleEn = String(
    out.titleEn ||
      (isDecomposedChild ? childSubItem?.product_name_en : v3?.sub_items?.[0]?.product_name_en) ||
      rawTextObj.title_en ||
      ''
  )
  const titleAr = String(
    out.titleAr ||
      (isDecomposedChild ? childSubItem?.product_name_ar : v3?.sub_items?.[0]?.product_name_ar) ||
      rawTextObj.title_ar ||
      ''
  )
  const titleOnly = isDecomposedChild
    ? normalizeArabicNumerals(`${titleEn} ${titleAr}`).trim()
    : normalizeArabicNumerals(`${titleEn} ${titleAr} ${rawTextObj.title_en || ''} ${rawTextObj.title_ar || ''}`).trim()
  const sizeOrWeight = normalizeArabicNumerals(
    String(out.sizeOrWeight || (!isDecomposedChild ? out.originalOcr?.sizeOrWeight : '') || '')
  ).trim()
  const v3Qty = isDecomposedChild ? {} : (v3?.quantity_and_promo || {})
  const v3Pricing = isDecomposedChild ? {} : (v3?.pricing || {})

  // Canonicalize any raw unit strings already present
  if (out.each_size_unit) {
    const canonEach = canonicalizeUnit(String(out.each_size_unit))
    if (canonEach && canonEach !== out.each_size_unit) {
      record('each_size_unit', out.each_size_unit, canonEach, 'canonicalized_each_size_unit')
      out.each_size_unit = canonEach
    }
  }
  if (out.total_content_unit) {
    const canonTot = canonicalizeUnit(String(out.total_content_unit))
    if (canonTot && canonTot !== out.total_content_unit) {
      record('total_content_unit', out.total_content_unit, canonTot, 'canonicalized_total_content_unit')
      out.total_content_unit = canonTot
    }
  }

  // --------------------------------------------------------------------------
  // 1. Physical Length & Roll Dimensions (`3x30mx300mm`, `400m+100m`, `350m`, `700m`)
  // --------------------------------------------------------------------------
  const rollDimMatch =
    MULTI_ROLL_WIDTH_LENGTH_REGEX.exec(rawSizeText) ||
    MULTI_ROLL_WIDTH_LENGTH_REGEX.exec(sizeOrWeight)

  if (rollDimMatch) {
    const rollCount = parseInt(rollDimMatch[1], 10)
    const rollLength = parseFloat(rollDimMatch[2])
    const lenUnit = canonicalizeUnit(rollDimMatch[3]) || 'm'
    if (Number.isFinite(rollCount) && rollCount > 0 && Number.isFinite(rollLength) && rollLength > 0) {
      const displaySpec = rawSizeText || sizeOrWeight || `${rollCount}x${rollLength}${lenUnit}`
      record('inner_pack_count', out.inner_pack_count, rollCount, 'preserved_roll_pack_count')
      record('each_size_value', out.each_size_value, rollLength, 'preserved_roll_length_value')
      record('each_size_unit', out.each_size_unit, lenUnit, 'preserved_roll_length_unit')
      record('sizeOrWeight', out.sizeOrWeight, displaySpec, 'preserved_roll_width_and_length_spec')

      out.inner_pack_count = rollCount
      out.each_size_value = rollLength
      out.each_size_unit = lenUnit
      out.total_content_value = Number((rollCount * rollLength).toFixed(4))
      out.total_content_unit = lenUnit
      out.sale_unit_type = rollCount > 1 ? 'pack' : 'piece'
      out.sizeOrWeight = displaySpec

      if (v3Qty) {
        v3Qty.manufacturer_pack_count = rollCount
        v3Qty.each_size_value = rollLength
        v3Qty.each_size_unit = lenUnit
      }
      rulesApplied.push('physical_length_dimensions_preserved')
    }
  } else if (rawSizeText && !/\d+\s*(?:ml|mm|g|kg|l)\b/i.test(rawSizeText)) {
    const mSingleOrPlus = METER_BONUS_OR_SINGLE_REGEX.exec(rawSizeText)
    if (mSingleOrPlus && (out.each_size_unit === 'pcs' || !out.each_size_unit)) {
      const baseMeters = parseFloat(mSingleOrPlus[1])
      const freeMeters = mSingleOrPlus[2] ? parseFloat(mSingleOrPlus[2]) : 0
      const totalMeters = Number((baseMeters + freeMeters).toFixed(4))
      const pack = typeof out.inner_pack_count === 'number' && out.inner_pack_count > 1 ? out.inner_pack_count : 1
      record('each_size_value', out.each_size_value, totalMeters, 'restored_meter_length_value')
      record('each_size_unit', out.each_size_unit, 'm', 'restored_meter_unit_from_pcs')
      out.each_size_value = totalMeters
      out.each_size_unit = 'm'
      out.total_content_value = Number((pack * totalMeters).toFixed(4))
      out.total_content_unit = 'm'
      out.sizeOrWeight = rawSizeText
      if (v3Qty) {
        v3Qty.each_size_value = totalMeters
        v3Qty.each_size_unit = 'm'
      }
      rulesApplied.push('meter_length_restored_from_pcs')
    }
  }

  // --------------------------------------------------------------------------
  // 2. Weighed-Per-Kilogram Preservation (`price_basis = per_kg` / `weighed_per_kg`)
  // --------------------------------------------------------------------------
  const isV3WeighedPerKg =
    v3Qty.sale_basis === 'weighed_per_kg' ||
    v3Qty.is_per_weight_pricing === true ||
    v3Pricing.price_basis === 'per_kg'
  const isTextPerKg = /\b(?:per\s*kg|\/\s*kg)\b|للكيلو|بالكيلو/i.test(`${rawSizeText} ${sizeOrWeight}`)
  const hasFixedMultipack = (Number(out.inner_pack_count || 1) > 1) || /\b\d+\s*[x×]\s*\d+/i.test(`${rawSizeText} ${sizeOrWeight}`)
  const hasExplicitFixedBagWeight =
    /\b\d+(?:\.\d+)?\s*(?:g|gm|gms|gram|kg|كجم|جم)\b/i.test(rawSizeText) &&
    !/^\s*1\s*(?:kg|كجم|كيلو)\s*$/i.test(rawSizeText) &&
    !/\b(?:per\s*kg|\/\s*kg)\b|للكيلو/i.test(rawSizeText)

  if (!hasFixedMultipack && !hasExplicitFixedBagWeight && (isV3WeighedPerKg || isTextPerKg || String(out.sale_unit_type || '').toLowerCase() === 'kg')) {
    const prevSaleUnit = out.sale_unit_type
    const prevEachVal = out.each_size_value
    const prevEachUnit = out.each_size_unit

    out.sale_unit_type = 'kg'
    out.price_basis = 'per_kg'
    out.is_per_weight_pricing = true
    out.is_indivisible_sale_unit = false

    // Do NOT misrepresent a 1kg comparison basis as an actual fixed 1kg manufacturer package
    const rawHasNullEach = v3Qty.each_size_value === null || v3Qty.each_size_value === undefined
    const syntheticOneKg =
      (out.each_size_value === 1 && canonicalizeUnit(out.each_size_unit) === 'kg') &&
      (rawHasNullEach || !rawSizeText || /\b(?:per\s*kg|\/\s*kg|1\s*kg)\b|للكيلو/i.test(`${rawSizeText} ${titleAr}`))

    if (syntheticOneKg || out.each_size_value === null || out.each_size_value === undefined) {
      out.each_size_value = null
      out.each_size_unit = null
      out.inner_pack_count = null
      out.total_content_value = null
      out.total_content_unit = null
      if (!rawSizeText || /^1kg$/i.test(String(out.sizeOrWeight || '').trim())) {
        out.sizeOrWeight = rawSizeText || null
      }
    }

    if (
      prevSaleUnit !== 'kg' ||
      prevEachVal !== out.each_size_value ||
      prevEachUnit !== out.each_size_unit
    ) {
      record('sale_unit_type', prevSaleUnit, 'kg', 'preserved_weighed_per_kg_basis')
      rulesApplied.push('weighed_per_kg_preserved')
    }
  }

  // --------------------------------------------------------------------------
  // 3. Heal & Prevent Unsafe Multipack Division (`10x1100g`, `24x200ml`, `8x135g`, etc.)
  // --------------------------------------------------------------------------
  const nxmMatch =
    (sizeOrWeight || '').match(/^(\d+)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(g|gm|gms|gram|grams|kg|ml|l|lt|ltr|pcs|pc|sheets?|rolls?|جم|جرام|كجم|مل|لتر)$/i) ||
    (rawSizeText || '').match(/^(\d+)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(g|gm|gms|gram|grams|kg|ml|l|lt|ltr|pcs|pc|sheets?|rolls?|جم|جرام|كجم|مل|لتر)$/i)

  if (nxmMatch && !rollDimMatch) {
    const nPack = parseInt(nxmMatch[1], 10)
    const perUnitVal = parseFloat(nxmMatch[2])
    const unitCanon = canonicalizeUnit(nxmMatch[3])

    if (nPack > 1 && Number.isFinite(perUnitVal) && perUnitVal > 0 && unitCanon) {
      const currentEach = out.each_size_value != null ? Number(out.each_size_value) : null
      const wasDividedByPack =
        currentEach !== null &&
        Number(out.inner_pack_count || 0) === nPack &&
        Math.abs(perUnitVal / nPack - currentEach) < 0.15 &&
        currentEach < perUnitVal * 0.9

      const titleHasMultipackNotation = /\b\d+\s*[x×]\s*\d+/i.test(titleOnly)
      const rawHasExplicitPerUnitEvidence =
        /\b\d+\s*[x×]\s*\d+/i.test(rawSizeText) ||
        /\d+\s*\+\s*\d+\s*free/i.test(rawSizeText)
      const isExplicitTotalNetBox = hasExplicitTotalBoxWeightEvidence({
        titleOnlyText: titleOnly,
        rawSizeText,
        rawBadgeText: rawBadge,
        multiWeight: perUnitVal,
        packCount: nPack,
        titleHasMultipackNotation,
        rawHasExplicitPerUnitEvidence,
        evidenceConflicts: [...(out.conflictCodes || []), ...(v3?.evidence_conflicts || [])],
        retailerCheckoutMultibuyQty: v3Qty?.retailer_checkout_multibuy_qty ?? out.promo_condition_quantity ?? null
      })

      if (wasDividedByPack && !isExplicitTotalNetBox) {
        record('each_size_value', out.each_size_value, perUnitVal, 'restored_multipack_per_unit_size')
        record('total_content_value', out.total_content_value, Number((nPack * perUnitVal).toFixed(4)), 'restored_multipack_total_content')
        out.inner_pack_count = nPack
        out.each_size_value = perUnitVal
        out.each_size_unit = unitCanon
        out.total_content_value = Number((nPack * perUnitVal).toFixed(4))
        out.total_content_unit = unitCanon
        out.sizeOrWeight = `${nPack}x${perUnitVal}${unitCanon}`
        if (out.sale_unit_type !== 'box') {
          out.sale_unit_type = 'pack'
        }
        if (v3Qty) {
          v3Qty.each_size_value = perUnitVal
          v3Qty.each_size_unit = unitCanon
          v3Qty.manufacturer_pack_count = nPack
          v3Qty.sale_basis = 'sealed_multipack'
        }
        if (Array.isArray(out.warnings)) {
          out.warnings = out.warnings.filter((w: string) => w !== 'DERIVED_EACH_INNER_PACK_WEIGHT')
        }
        rulesApplied.push('restored_unsafe_multipack_division')
      }
    }
  }

  // --------------------------------------------------------------------------
  // 4. Stale Squared NxN Piece String Cleanup (`10x10pcs` -> `10pcs`)
  // --------------------------------------------------------------------------
  const staleSqMatch = (out.sizeOrWeight || '').match(/^(\d+)\s*[x×]\s*(\d+)\s*(pcs?|pc|pieces?)$/i)
  if (
    staleSqMatch &&
    Number(staleSqMatch[1]) === Number(staleSqMatch[2]) &&
    Number(out.inner_pack_count) === 1 &&
    Number(out.each_size_value) === Number(staleSqMatch[1])
  ) {
    const nVal = Number(staleSqMatch[1])
    if (!new RegExp(`\\b${nVal}\\s*[x×]\\s*${nVal}\\b`, 'i').test(titleOnly)) {
      const cleanSizeStr = `${nVal}pcs`
      record('sizeOrWeight', out.sizeOrWeight, cleanSizeStr, 'cleaned_stale_nxn_size_string')
      out.sizeOrWeight = cleanSizeStr
      rulesApplied.push('cleaned_stale_nxn_size_string')
    }
  }

  // --------------------------------------------------------------------------
  // 5. Cookware & Kitchenware Component Set Semantics (Page 56 sets: 8Pcs, 12Pcs, 9Pcs, 2.5/1.5/1L)
  // --------------------------------------------------------------------------
  const domain = detectItemDomainFromTitle(
    titleEn,
    titleAr,
    out.itemDomain || out.category || v3?.non_grocery_specs?.domain,
    { commodityTag: v3?.category_evidence?.commodity_tag || null }
  )
  const isCookwareSet =
    (domain === 'other_non_grocery' || domain === 'household' || domain === 'appliance') &&
    COOKWARE_SET_REGEX.test(`${titleEn} ${titleAr} ${rawTextObj.title_en || ''} ${rawTextObj.title_ar || ''}`)

  if (isCookwareSet && ((typeof out.inner_pack_count === 'number' && out.inner_pack_count > 1 && out.each_size_value == null) ||
    (Array.isArray(out.conflictCodes) && out.conflictCodes.includes('PROMO_QTY_VS_MFG_PACK_CONFLICT')))) {
    const setPcsMatch =
      rawSizeText.match(/^(\d+)\s*(?:pcs?|pieces?|حبة|قطع)$/i) ||
      titleOnly.match(/\b(\d+)\s*(?:pcs?|pieces?|piece\s*set)\b/i)
    const setMultiCapMatch = rawSizeText.match(/^\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?){1,4}\s*[a-zA-Z]+$/)

    record('inner_pack_count', out.inner_pack_count, 1, 'cookware_set_is_one_purchased_unit')
    out.inner_pack_count = 1
    out.sale_unit_type = 'piece'
    out.is_indivisible_sale_unit = true

    if (setPcsMatch) {
      const compCount = parseInt(setPcsMatch[1], 10)
      out.each_size_value = compCount
      out.each_size_unit = 'pcs'
      out.total_content_value = compCount
      out.total_content_unit = 'pcs'
      out.sizeOrWeight = `${compCount} Pcs Set`
    } else if (setMultiCapMatch) {
      out.each_size_value = null
      out.each_size_unit = null
      out.total_content_value = null
      out.total_content_unit = null
      out.sizeOrWeight = rawSizeText
    }
    if (v3Qty) {
      v3Qty.manufacturer_pack_count = 1
      v3Qty.sale_basis = 'single_unit'
    }
    if (Array.isArray(out.conflictCodes)) {
      out.conflictCodes = out.conflictCodes.filter((c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
    }
    const existingOtherConflicts = [...(out.conflictCodes || []), ...(out.quarantineReasons || [])]
    if (Array.isArray(out.quarantineReasons)) {
      out.quarantineReasons = clearResolvedQuantityConflictCodes(
        out.quarantineReasons,
        ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
        existingOtherConflicts
      )
    }
    if (Array.isArray(out.warnings)) {
      out.warnings = out.warnings.filter((w: string) => w !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
    }
    rulesApplied.push('cookware_set_component_semantics_normalized')
  }

  // --------------------------------------------------------------------------
  // 6. Unambiguous Additive Promos (`2x1.5L+500ml`, `200PCS 2 حبة` bonded twin-pack)
  // --------------------------------------------------------------------------
  const additive = parseAdditiveBonusExpression(rawSizeText || sizeOrWeight)
  if (additive && additive.packCount >= 1 && additive.dimension !== 'other') {
    const totalMeas = normalizeMeasurement(additive.totalInEachUnit, additive.eachUnit)
    if (totalMeas && additive.eachUnit !== 'm') {
      // Example: 2x1.5L+500ml => pack=2, each=1.5 l, total=3.5 l
      record('inner_pack_count', out.inner_pack_count, additive.packCount, 'additive_promo_pack_count')
      record('each_size_value', out.each_size_value, additive.eachValue, 'additive_promo_each_size')
      record('total_content_value', out.total_content_value, additive.totalInEachUnit, 'additive_promo_total_content')
      out.inner_pack_count = additive.packCount
      out.each_size_value = additive.eachValue
      out.each_size_unit = additive.eachUnit
      out.total_content_value = additive.totalInEachUnit
      out.total_content_unit = additive.eachUnit
      out.sale_unit_type = additive.packCount > 1 ? 'pack' : 'piece'
      out.free_units_text = `+${additive.bonusValue}${additive.bonusUnit}`
      out.factory_bonus_extra_value = additive.bonusValue
      out.factory_bonus_extra_unit = additive.bonusUnit
      out.factory_bonus_paid_qty = null
      out.factory_bonus_free_qty = null
      out.sizeOrWeight = rawSizeText || sizeOrWeight
      if (Array.isArray(out.conflictCodes)) {
        out.conflictCodes = out.conflictCodes.filter((c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
      }
      if (Array.isArray(out.quarantineReasons)) {
        out.quarantineReasons = clearResolvedQuantityConflictCodes(
          out.quarantineReasons,
          ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
          [...(out.conflictCodes || []), ...(out.quarantineReasons || [])]
        )
      }
      if (Array.isArray(out.warnings)) {
        out.warnings = out.warnings.filter((w: string) => w !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
      }
      rulesApplied.push('unambiguous_additive_bonus_preserved')
    }
  }

  // Banded multi-tub count pack without competing promo condition (e.g. Rex 200PCS 2 حبة => 2x200pcs)
  const bondedTwinPcs = rawSizeText.match(/^(\d+)\s*(?:pcs?|pieces?)\s+(\d+)\s*(?:حبة|حبات|pcs?)$/i)
  if (
    bondedTwinPcs &&
    Number(bondedTwinPcs[1]) === Number(out.each_size_value) &&
    Number(bondedTwinPcs[2]) === Number(out.inner_pack_count) &&
    !rawBadge &&
    Array.isArray(out.conflictCodes) &&
    out.conflictCodes.includes('PROMO_QTY_VS_MFG_PACK_CONFLICT')
  ) {
    out.conflictCodes = out.conflictCodes.filter((c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
    if (Array.isArray(out.quarantineReasons)) {
      out.quarantineReasons = clearResolvedQuantityConflictCodes(
        out.quarantineReasons,
        ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
        [...(out.conflictCodes || []), ...(out.quarantineReasons || [])]
      )
    }
    if (Array.isArray(out.warnings)) {
      out.warnings = out.warnings.filter((w: string) => w !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
    }
    rulesApplied.push('bonded_multipack_count_resolved')
  }

  // --------------------------------------------------------------------------
  // 7. Indivisible Egg Tray Normalization (1 tray = 30 eggs, never 30 trays or 30x30=900)
  // --------------------------------------------------------------------------
  const isEggOffer = /\b(?:egg|eggs)\b|بيض/i.test(titleOnly) && !/\beggplant\b|باذنجان/i.test(titleOnly)
  if (isEggOffer && !/\b30\s*[x×*]\s*30\b/i.test(`${titleOnly} ${rawSizeText}`)) {
    const ev = Number(out.each_size_value || 0)
    const ipc = Number(out.inner_pack_count || 0)
    const eu = String(out.each_size_unit || '').toLowerCase()
    const isCountUnit = !eu || eu === 'piece' || eu === 'pcs' || eu === 'pc' || eu === 'egg' || eu === 'tray'
    const hasExplicitTrayCue = /\btray\b|طبق/i.test(`${titleOnly} ${rawSizeText}`) || out.sale_unit_type === 'tray'
    if (
      isCountUnit &&
      ((ev === 1 && ipc > 1) || (ev > 1 && ipc === ev) || (ev > 1 && (ipc === 1 || ipc === 0) && hasExplicitTrayCue))
    ) {
      const eggCount = ev > 1 ? ev : ipc
      record('sale_unit_type', out.sale_unit_type, 'tray', 'egg_tray_normalized_as_indivisible_tray')
      record('inner_pack_count', out.inner_pack_count, 1, 'egg_tray_single_tray_count')
      record('each_size_value', out.each_size_value, eggCount, 'egg_tray_eggs_per_tray')
      out.sale_unit_type = 'tray'
      out.inner_pack_count = 1
      out.each_size_value = eggCount
      out.each_size_unit = 'piece'
      out.total_content_value = eggCount
      out.total_content_unit = 'piece'
      out.is_indivisible_sale_unit = true
      if (!out.price_basis || out.price_basis === 'per_pack') {
        out.price_basis = 'per_item'
      }
      rulesApplied.push('indivisible_egg_tray_normalized')
    }
  }

  return { normalizedOffer: out as T, mutations, rulesApplied }
}

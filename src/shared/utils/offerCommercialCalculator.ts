/**
 * Authoritative Shared Offer Commercial & Measurement Normalization Helper
 * Single source of truth used across:
 *   - Normalization & Revalidation
 *   - Non-Catalog Publication Policy
 *   - Publication Payloads & Pre-Publication Reconciler
 *   - Consumer Comparison Denominator Alignment
 */

import { detectItemDomainFromTitle } from './priceAndUnitNormalizer'
import { parseAdditiveBonusExpression } from './unitEquivalence'

export type CanonicalUnitCode =
  | 'kg'
  | 'g'
  | 'liter'
  | 'ml'
  | 'piece'
  | 'pack'
  | 'box'
  | 'tray'
  | 'diaper'
  | 'wash'
  | 'capsule'
  | 'egg'
  | 'sheet'
  | 'roll'

const SUPPORTED_CANONICAL_UNITS = new Set<CanonicalUnitCode>([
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
  'roll'
])

const UNIT_ALIAS_MAP: Record<string, CanonicalUnitCode> = {
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  kilo: 'kg',
  كجم: 'kg',
  كيلو: 'kg',
  كيلوجرام: 'kg',
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  جم: 'g',
  جرام: 'g',
  غ: 'g',
  l: 'liter',
  lt: 'liter',
  ltr: 'liter',
  liter: 'liter',
  litre: 'liter',
  liters: 'liter',
  litres: 'liter',
  لتر: 'liter',
  ml: 'ml',
  milliliter: 'ml',
  millilitre: 'ml',
  milliliters: 'ml',
  مل: 'ml',
  ملل: 'ml',
  pc: 'piece',
  pcs: 'piece',
  piece: 'piece',
  pieces: 'piece',
  each: 'piece',
  item: 'piece',
  حبة: 'piece',
  قطعة: 'piece',
  pack: 'pack',
  packs: 'pack',
  pk: 'pack',
  عبوة: 'pack',
  باكيت: 'pack',
  box: 'box',
  boxes: 'box',
  carton: 'box',
  cartons: 'box',
  كرتون: 'box',
  علبة: 'box',
  tray: 'tray',
  trays: 'tray',
  طبق: 'tray',
  diaper: 'diaper',
  diapers: 'diaper',
  حفاضة: 'diaper',
  wash: 'wash',
  washes: 'wash',
  غسلة: 'wash',
  capsule: 'capsule',
  capsules: 'capsule',
  كبسولة: 'capsule',
  egg: 'egg',
  eggs: 'egg',
  بيضة: 'egg',
  sheet: 'sheet',
  sheets: 'sheet',
  ورقة: 'sheet',
  منديل: 'sheet',
  roll: 'roll',
  rolls: 'roll',
  رول: 'roll',
  لفة: 'roll'
}

const DISCRETE_COUNT_DENOMINATOR_UNITS = new Set<CanonicalUnitCode>([
  'piece',
  'pack',
  'box',
  'tray',
  'diaper',
  'wash',
  'capsule',
  'egg',
  'sheet',
  'roll'
])

export type LoyaltyRequirementState = 'required' | 'not_required' | 'unknown'

export interface NormalizedLoyaltyEligibility {
  loyaltyRequirement: LoyaltyRequirementState
  /**
   * Authoritative offer-level value written to nullable offers.loyalty_requirement:
   * - null: no explicit offer-level statement -> inherits offer_sources.default_loyalty_requirement
   * - 'unknown': explicitly uncertain or conflicting offer-level evidence -> stays 'unknown'
   * - 'required' | 'not_required': explicit offer-level override
   */
  offerLoyaltyRequirement: LoyaltyRequirementState | null
  isLoyaltyRequired: boolean
  loyaltyProgramName: string | null
  verifiedNonMemberPrice: number | null
}

const LOYALTY_KEYWORD_REGEX =
  /\b(?:iktissab|share|myclub|panda\s*plus|tamimi\s*rewards?|loyalty|member(?:s)?\s*(?:price|only)|club\s*card)\b|اكتساب|إكتساب|بطاقة\s*(?:الولاء|العائلة|شير|العضوية)|للأعضاء|أعضاء/i

/**
 * Resolves 3-state loyalty eligibility (`required` | `not_required` | `unknown`)
 * deterministically from explicit evidence without defaulting unknown -> not_required,
 * while distinguishing missing offer-level data (`offerLoyaltyRequirement: null`)
 * from explicitly uncertain or conflicting offer evidence (`'unknown'`).
 */
export function normalizeLoyaltyEligibility(offer: Record<string, any>): NormalizedLoyaltyEligibility {
  const canonical = (offer.canonical || {}) as Record<string, any>
  const rawReq = String(
    offer.loyalty_requirement ??
      offer.loyaltyRequirement ??
      canonical?.eligibility?.loyalty?.requirement ??
      ''
  )
    .trim()
    .toLowerCase()

  const rawProgram =
    offer.loyalty_program_name ??
    offer.loyaltyProgramName ??
    offer.canonical?.price_terms?.loyalty_program_name ??
    offer.canonical?.reconciled_v3?.quantity_and_promo?.loyalty_program_name ??
    offer.canonical?.reconciled_v3?.source_card?.loyalty_program_name ??
    offer.canonical?.eligibility?.loyalty?.program_id ??
    null
  const loyaltyProgramName =
    typeof rawProgram === 'string' && rawProgram.trim() ? rawProgram.trim() : null

  const explicitFlag =
    offer.loyalty_required ??
    offer.is_loyalty_required ??
    offer.canonical?.price_terms?.loyalty_required ??
    offer.canonical?.reconciled_v3?.quantity_and_promo?.loyalty_required ??
    offer.canonical?.reconciled_v3?.source_card?.is_loyalty_page ??
    null

  const combinedText = [
    offer.promoNotes,
    offer.promo_notes,
    offer.condition_text,
    offer.canonical?.promotion?.condition_text,
    offer.canonical?.price_terms?.promo_conditions
  ]
    .filter(Boolean)
    .join(' ')

  const rawNonMember =
    offer.verified_non_member_price ??
    offer.verifiedNonMemberPrice ??
    offer.canonical?.price_terms?.verified_current_non_member_price ??
    null
  const parsedNonMember =
    rawNonMember != null && Number.isFinite(Number(rawNonMember)) && Number(rawNonMember) > 0
      ? Number(Number(rawNonMember).toFixed(2))
      : null

  const hasPositiveLoyaltyEvidence =
    rawReq === 'required' ||
    explicitFlag === true ||
    offer.promotion_mechanic === 'loyalty_required' ||
    offer.promotion_mechanic === 'loyalty_price' ||
    Boolean(loyaltyProgramName) ||
    LOYALTY_KEYWORD_REGEX.test(combinedText)

  const hasNegativeLoyaltyEvidence = rawReq === 'not_required' || explicitFlag === false
  const hasExplicitUncertainty =
    rawReq === 'unknown' ||
    /\b(?:may\s+require|possibly\s+loyalty)\b/i.test(combinedText) ||
    (hasPositiveLoyaltyEvidence && hasNegativeLoyaltyEvidence)

  if (hasExplicitUncertainty) {
    return {
      loyaltyRequirement: 'unknown',
      offerLoyaltyRequirement: 'unknown',
      isLoyaltyRequired: false,
      loyaltyProgramName,
      verifiedNonMemberPrice: null
    }
  }

  if (hasPositiveLoyaltyEvidence) {
    return {
      loyaltyRequirement: 'required',
      offerLoyaltyRequirement: 'required',
      isLoyaltyRequired: true,
      loyaltyProgramName,
      verifiedNonMemberPrice: parsedNonMember
    }
  }

  if (hasNegativeLoyaltyEvidence) {
    return {
      loyaltyRequirement: 'not_required',
      offerLoyaltyRequirement: 'not_required',
      isLoyaltyRequired: false,
      loyaltyProgramName: null,
      verifiedNonMemberPrice: null
    }
  }

  return {
    loyaltyRequirement: 'unknown',
    offerLoyaltyRequirement: null,
    isLoyaltyRequired: false,
    loyaltyProgramName: null,
    verifiedNonMemberPrice: null
  }
}

const NON_COMPARABLE_LENGTH_UNIT_ALIAS_MAP: Record<string, string> = {
  m: 'm',
  meter: 'm',
  meters: 'm',
  metre: 'm',
  metres: 'm',
  متر: 'm',
  cm: 'cm',
  centimeter: 'cm',
  centimeters: 'cm',
  centimetre: 'cm',
  centimetres: 'cm',
  سم: 'cm',
  سنتيمتر: 'cm',
  mm: 'mm',
  millimeter: 'mm',
  millimeters: 'mm',
  millimetre: 'mm',
  millimetres: 'mm',
  ملم: 'mm',
  ملمتر: 'mm',
  in: 'inch',
  inch: 'inch',
  inches: 'inch',
  بوصة: 'inch'
}

export function isLengthDimensionUnitCode(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false
  return Boolean(NON_COMPARABLE_LENGTH_UNIT_ALIAS_MAP[raw.trim().toLowerCase()])
}

export function normalizeMeasurementUnitCode(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null
  const cleaned = raw.trim().toLowerCase()
  if (!cleaned) return null
  return UNIT_ALIAS_MAP[cleaned] ?? NON_COMPARABLE_LENGTH_UNIT_ALIAS_MAP[cleaned] ?? cleaned
}

export function isSupportedCanonicalUnitCode(raw?: string | null): raw is CanonicalUnitCode {
  const norm = normalizeMeasurementUnitCode(raw)
  return Boolean(norm && SUPPORTED_CANONICAL_UNITS.has(norm as CanonicalUnitCode))
}

export function normalizeArabicDigitsForMath(input: string): string {
  return String(input || '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
}

export interface CheckoutAndBonusQuantities {
  retailerCheckoutMultibuyQty: number | null
  factoryBonusPaidQty: number | null
  factoryBonusFreeQty: number | null
  hasInvalidQuantity?: boolean
  invalidReason?: string | null
}

function parseStrictPositiveInt(val: unknown): { value: number | null; isInvalid: boolean } {
  if (val === null || val === undefined || val === '') {
    return { value: null, isInvalid: false }
  }
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    return { value: null, isInvalid: true }
  }
  return { value: n, isInvalid: false }
}

export function resolveCheckoutAndBonusQuantities(offer: Record<string, any>): CheckoutAndBonusQuantities {
  const canonical = (offer.canonical || {}) as Record<string, any>
  const reconciledPromo = canonical?.reconciled_v3?.quantity_and_promo || {}
  const priceTerms = canonical?.price_terms || {}

  const rawMultibuy =
    offer.retailer_checkout_multibuy_qty ??
    offer.promo_condition_quantity ??
    priceTerms.retailer_checkout_multibuy_qty ??
    reconciledPromo.retailer_checkout_multibuy_qty ??
    null
  const multibuyParsed = parseStrictPositiveInt(rawMultibuy)
  if (multibuyParsed.isInvalid) {
    return {
      retailerCheckoutMultibuyQty: null,
      factoryBonusPaidQty: null,
      factoryBonusFreeQty: null,
      hasInvalidQuantity: true,
      invalidReason: `Invalid non-integer or non-positive checkout multibuy quantity: ${rawMultibuy}`
    }
  }
  const retailerCheckoutMultibuyQty =
    multibuyParsed.value != null && multibuyParsed.value >= 2 ? multibuyParsed.value : null

  const rawPaid =
    offer.factory_bonus_paid_qty ??
    reconciledPromo.factory_bonus_paid_qty ??
    canonical?.promotion?.factory_bonus_paid_qty ??
    null
  const rawFree =
    offer.factory_bonus_free_qty ??
    reconciledPromo.factory_bonus_free_qty ??
    canonical?.promotion?.factory_bonus_free_qty ??
    null

  const paidParsed = parseStrictPositiveInt(rawPaid)
  const freeParsed = parseStrictPositiveInt(rawFree)
  if (paidParsed.isInvalid || freeParsed.isInvalid) {
    return {
      retailerCheckoutMultibuyQty,
      factoryBonusPaidQty: null,
      factoryBonusFreeQty: null,
      hasInvalidQuantity: true,
      invalidReason: 'Invalid non-integer or non-positive factory bonus quantity.'
    }
  }

  let paidQty = paidParsed.value
  let freeQty = freeParsed.value

  if ((paidQty == null || freeQty == null) && typeof offer.free_units_text === 'string' && offer.free_units_text.trim()) {
    const m = normalizeArabicDigitsForMath(offer.free_units_text).match(/(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)/)
    if (m) {
      const p = Number(m[1])
      const f = Number(m[2])
      if (Number.isInteger(p) && p > 0 && Number.isInteger(f) && f > 0) {
        paidQty = p
        freeQty = f
      } else {
        return {
          retailerCheckoutMultibuyQty,
          factoryBonusPaidQty: null,
          factoryBonusFreeQty: null,
          hasInvalidQuantity: true,
          invalidReason: `Fractional or non-positive factory bonus ratio in "${offer.free_units_text}".`
        }
      }
    }
  }

  if ((paidQty != null && freeQty == null) || (paidQty == null && freeQty != null)) {
    return {
      retailerCheckoutMultibuyQty,
      factoryBonusPaidQty: null,
      factoryBonusFreeQty: null,
      hasInvalidQuantity: true,
      invalidReason: 'Factory bonus requires both paid and free quantities.'
    }
  }

  return {
    retailerCheckoutMultibuyQty,
    factoryBonusPaidQty: paidQty,
    factoryBonusFreeQty: freeQty,
    hasInvalidQuantity: false,
    invalidReason: null
  }
}

const UNIT_PRICE_ELIGIBLE_PRICE_BASES = new Set<string>([
  'each',
  'per_item',
  'per_pack',
  'per_package',
  'buy_n',
  'multi_buy_checkout',
  'per_kg',
  'per_liter',
  'factory_packaged_bonus'
])

export function resolveIsPerWeightOrLooseCommodity(offer: Record<string, any>): boolean {
  const saleUnit = normalizeMeasurementUnitCode(offer.sale_unit_type)
  const eachUnit = normalizeMeasurementUnitCode(offer.each_size_unit)
  const priceBasis = String(
    offer.price_basis ||
      offer.canonical?.price_terms?.price_basis ||
      offer.canonical?.reconciled_v3?.pricing?.price_basis ||
      ''
  )
    .toLowerCase()
    .trim()

  // Authoritative structured selling basis takes absolute precedence
  if (saleUnit === 'kg' || saleUnit === 'liter' || priceBasis === 'per_kg' || priceBasis === 'per_liter') {
    return true
  }
  if (
    Boolean(offer.is_per_weight_pricing) ||
    Boolean(offer.canonical?.reconciled_v3?.quantity_and_promo?.is_per_weight_pricing)
  ) {
    return true
  }

  // Explicitly indivisible sealed goods (e.g. sealed 1kg rice or 1L milk) are NOT loose weight/volume
  if (offer.is_indivisible_sale_unit === true) {
    return false
  }
  // Explicitly divisible weight/volume items (is_indivisible_sale_unit === false) default to loose commodity
  if (offer.is_indivisible_sale_unit === false && (eachUnit === 'kg' || eachUnit === 'liter')) {
    return true
  }

  const combinedTitle = normalizeArabicDigitsForMath(`${offer.titleEn || offer.title_en || ''} ${offer.titleAr || offer.title_ar || ''}`)
  return /\b(?:per\s*kg|\/\s*kg|per\s*lit(?:er|re)|\/\s*l(?:iter|tre|tr)?)\b|للكيلو|بالكيلو|للتر|باللتر/i.test(combinedTitle)
}

export function resolveEffectiveIndivisibleSaleUnit(offer: Record<string, any>): boolean {
  return !resolveIsPerWeightOrLooseCommodity(offer)
}

export function resolveOfferPriceBasis(offer: Record<string, any>): string {
  const explicit = String(
    offer.price_basis ||
      offer.canonical?.reconciled_v3?.pricing?.price_basis ||
      offer.canonical?.price_terms?.price_basis ||
      offer.canonical?.price_terms?.source_reported_price_basis ||
      ''
  )
    .toLowerCase()
    .trim()

  if (explicit === 'unknown') {
    return 'unknown'
  }
  if (explicit) {
    if (explicit === 'each' || explicit === 'per_item') return 'each'
    return explicit
  }

  if (resolveIsPerWeightOrLooseCommodity(offer)) {
    const saleUnit = normalizeMeasurementUnitCode(offer.sale_unit_type)
    const eachUnit = normalizeMeasurementUnitCode(offer.each_size_unit)
    return saleUnit === 'liter' || eachUnit === 'liter' ? 'per_liter' : 'per_kg'
  }

  const { retailerCheckoutMultibuyQty } = resolveCheckoutAndBonusQuantities(offer)
  if (retailerCheckoutMultibuyQty != null && retailerCheckoutMultibuyQty >= 2) {
    return 'buy_n'
  }

  const saleUnit = normalizeMeasurementUnitCode(offer.sale_unit_type)
  const rawPack = offer.inner_pack_count != null ? Number(offer.inner_pack_count) : null
  if (saleUnit === 'pack' || (rawPack !== null && Number.isFinite(rawPack) && rawPack > 1)) {
    return 'per_pack'
  }

  const eachVal = offer.each_size_value != null ? Number(offer.each_size_value) : null
  if (
    saleUnit === 'piece' &&
    (rawPack === 1 || rawPack === null) &&
    (offer.is_indivisible_sale_unit === true || (eachVal !== null && Number.isFinite(eachVal) && eachVal > 0))
  ) {
    return 'each'
  }

  return 'unknown'
}

export type OfferOriginalPriceBasis =
  | 'checkout_total'
  | 'per_retail_unit'
  | 'per_kg'
  | 'per_liter'
  | 'unknown'

const VALID_ORIGINAL_PRICE_BASES = new Set<OfferOriginalPriceBasis>([
  'checkout_total',
  'per_retail_unit',
  'per_kg',
  'per_liter',
  'unknown'
])

/**
 * Resolves offers.original_price_basis strictly from supported extraction/operator evidence.
 * - Returns null when no positive original_price exists.
 * - Never assumes a multibuy offer's printed original price equals the checkout total
 *   unless explicit evidence specifies 'checkout_total'.
 */
export function resolveOfferOriginalPriceBasis(offer: Record<string, any>): OfferOriginalPriceBasis | null {
  const rawOriginal = offer.originalPrice ?? offer.original_price ?? null
  const originalNum = rawOriginal !== null && rawOriginal !== undefined && rawOriginal !== '' ? Number(rawOriginal) : null
  if (originalNum === null || !Number.isFinite(originalNum) || originalNum <= 0) {
    return null
  }

  const rawExplicit = String(
    offer.original_price_basis ??
      offer.originalPriceBasis ??
      offer.canonical?.price_terms?.original_price_basis ??
      offer.canonical?.reconciled_v3?.pricing?.original_price_basis ??
      ''
  )
    .toLowerCase()
    .trim()

  if (rawExplicit) {
    if (rawExplicit === 'each' || rawExplicit === 'per_item' || rawExplicit === 'per_pack' || rawExplicit === 'per_package') {
      return 'per_retail_unit'
    }
    if (rawExplicit === 'single_retail_unit' || rawExplicit === 'single_retail_unit_for_multipack' || rawExplicit === 'incompatible') {
      return 'unknown'
    }
    if (VALID_ORIGINAL_PRICE_BASES.has(rawExplicit as OfferOriginalPriceBasis)) {
      return rawExplicit as OfferOriginalPriceBasis
    }
  }

  const priceBasis = resolveOfferPriceBasis(offer)
  const { retailerCheckoutMultibuyQty } = resolveCheckoutAndBonusQuantities(offer)
  const isCheckoutMultibuy =
    (retailerCheckoutMultibuyQty !== null && retailerCheckoutMultibuyQty >= 2) ||
    priceBasis === 'buy_n' ||
    priceBasis === 'multi_buy_checkout' ||
    priceBasis === 'buy_x_get_y_checkout'

  if (isCheckoutMultibuy) {
    // Do not assume single-unit original price equals the multi-buy checkout total without explicit evidence
    return 'unknown'
  }

  if (priceBasis === 'per_kg') return 'per_kg'
  if (priceBasis === 'per_liter') return 'per_liter'
  if (
    priceBasis === 'each' ||
    priceBasis === 'per_item' ||
    priceBasis === 'per_pack' ||
    priceBasis === 'per_package' ||
    priceBasis === 'factory_packaged_bonus'
  ) {
    return 'per_retail_unit'
  }

  return 'unknown'
}

export interface AuthoritativeUnitPricingResult {
  unitPrice: number | null
  unitPriceUnit: CanonicalUnitCode | null
  basisEstablished: boolean
  suppressionReason?: string | null
  effectivePricePerRetailUnit: number | null
  comparisonUnitPrice: number | null
  comparisonDenominatorQty: number | null
  comparisonDenominatorUnit: CanonicalUnitCode | null
  retailerCheckoutMultibuyQty: number | null
  factoryBonusPaidQty: number | null
  factoryBonusFreeQty: number | null
}

function round4(val: number): number {
  return Number(val.toFixed(4))
}

function toDimensionBase(value: number, unit: CanonicalUnitCode): { dim: 'mass' | 'volume'; base: number } | null {
  if (unit === 'kg') return { dim: 'mass', base: value * 1000 }
  if (unit === 'g') return { dim: 'mass', base: value }
  if (unit === 'liter') return { dim: 'volume', base: value * 1000 }
  if (unit === 'ml') return { dim: 'volume', base: value }
  return null
}

export function resolveDuplicateDiscreteCountSemantics(params: {
  eachVal: number | null
  eachUnit: CanonicalUnitCode | null
  packCount: number | null
  totalVal: number | null
  totalUnit: CanonicalUnitCode | null
  rawText: string
}): {
  mode: 'normal' | 'single_pack_deduplicated' | 'explicit_nested_multipack' | 'ambiguous_suppress'
  effectiveUnitsPerRetailPack: number | null
} {
  const { eachVal, eachUnit, packCount, totalVal, totalUnit, rawText } = params
  if (
    eachVal == null ||
    eachVal <= 1 ||
    !eachUnit ||
    !DISCRETE_COUNT_DENOMINATOR_UNITS.has(eachUnit) ||
    packCount == null ||
    packCount <= 1 ||
    eachVal !== packCount
  ) {
    return { mode: 'normal', effectiveUnitsPerRetailPack: null }
  }

  const normalizedRaw = normalizeArabicDigitsForMath(rawText || '').toLowerCase()
  const nestedRegex = new RegExp(`\\b${eachVal}\\s*[x×*]\\s*${eachVal}\\b`, 'i')
  if (nestedRegex.test(normalizedRaw)) {
    return {
      mode: 'explicit_nested_multipack',
      effectiveUnitsPerRetailPack: eachVal * packCount
    }
  }

  const anyMultiFactorRegex = /\b\d+\s*[x×*]\s*\d+\b/i
  if (totalVal != null && totalUnit === eachUnit) {
    if (Math.abs(totalVal - eachVal) <= 0.01) {
      return {
        mode: 'single_pack_deduplicated',
        effectiveUnitsPerRetailPack: eachVal
      }
    }
    if (Math.abs(totalVal - eachVal * packCount) <= 0.01 && anyMultiFactorRegex.test(normalizedRaw)) {
      return {
        mode: 'explicit_nested_multipack',
        effectiveUnitsPerRetailPack: totalVal
      }
    }
    return { mode: 'ambiguous_suppress', effectiveUnitsPerRetailPack: null }
  }

  // If explicit single-pack count wording exists without an N x N multiplier, treat equal numbers as single N-piece pack
  const singlePackRegex = new RegExp(
    `\\b${eachVal}\\s*(?:pcs?|pieces?|packs?|eggs?|sheets?|rolls?|diapers?|capsules?|حبة|حبات|قطع|قطعة|بيضة|بيض|منديل|رول|لفة|حفاضة)\\b`,
    'i'
  )
  if (!anyMultiFactorRegex.test(normalizedRaw) && singlePackRegex.test(normalizedRaw)) {
    return {
      mode: 'single_pack_deduplicated',
      effectiveUnitsPerRetailPack: eachVal
    }
  }

  // Equal duplicate discrete count (e.g. 6 pieces & inner_pack_count=6) without explicit nested multiplier: suppress unsafe /36 division
  return { mode: 'ambiguous_suppress', effectiveUnitsPerRetailPack: null }
}

export function computeAuthoritativeUnitPricing(
  offer: Record<string, any>,
  promoPrice: number,
  isAssortment: boolean,
  isHeterogeneousBundle?: boolean
): AuthoritativeUnitPricingResult {
  const bonusAndMultibuy = resolveCheckoutAndBonusQuantities(offer)
  const { retailerCheckoutMultibuyQty, factoryBonusPaidQty, factoryBonusFreeQty } = bonusAndMultibuy

  const suppressed = (reason: string): AuthoritativeUnitPricingResult => ({
    unitPrice: null,
    unitPriceUnit: null,
    basisEstablished: false,
    suppressionReason: reason,
    effectivePricePerRetailUnit: null,
    comparisonUnitPrice: null,
    comparisonDenominatorQty: null,
    comparisonDenominatorUnit: null,
    retailerCheckoutMultibuyQty,
    factoryBonusPaidQty,
    factoryBonusFreeQty
  })

  const isUniformSizeAssortment = Boolean(
    offer.is_uniform_size_across_variants === true ||
      offer.canonical?.assortment?.is_uniform_size === true ||
      offer.canonical?.reconciled_v3?.source_card?.raw_text?.is_uniform_size_across_variants === true
  )
  if (!Number.isFinite(promoPrice) || promoPrice <= 0) {
    return suppressed('NON_POSITIVE_PRICE')
  }
  if (isAssortment && !isUniformSizeAssortment) {
    return suppressed('UNRESOLVED_ASSORTMENT')
  }
  if (isHeterogeneousBundle) {
    return suppressed('HETEROGENEOUS_BUNDLE')
  }
  if (bonusAndMultibuy.hasInvalidQuantity) {
    return suppressed('INVALID_CHECKOUT_OR_BONUS_QUANTITY')
  }

  // Grocery-Only Commercial Unit Pricing Policy (WIFRAN UAT-03A):
  // Unit pricing & comparison metrics are strictly permitted exclusively for genuine `grocery` items.
  const rawExplicitDomain =
    offer.item_domain ??
    offer.itemDomain ??
    offer.canonical?.product?.item_domain ??
    offer.canonical?.product_facts?.item_domain ??
    offer.product?.item_domain ??
    null
  const normalizedExplicitDomain =
    typeof rawExplicitDomain === 'string' && rawExplicitDomain.trim()
      ? rawExplicitDomain.trim().toLowerCase()
      : null
  const resolvedDomain = detectItemDomainFromTitle(
    offer.title_en ?? offer.titleEn ?? offer.canonical?.product?.title_en ?? null,
    offer.title_ar ?? offer.titleAr ?? offer.canonical?.product?.title_ar ?? null,
    normalizedExplicitDomain,
    {
      commodityTag:
        offer.commodity_tag ??
        offer.canonical?.product?.commodity_tag ??
        null,
      categoryHint:
        offer.category_slug ??
        offer.category ??
        offer.canonical?.product?.category_hint ??
        null
    }
  )
  const isGroceryDomain =
    resolvedDomain === 'grocery' &&
    (!normalizedExplicitDomain ||
      normalizedExplicitDomain === 'grocery' ||
      normalizedExplicitDomain === 'unknown')
  if (!isGroceryDomain) {
    return suppressed(resolvedDomain === 'unknown' ? 'UNKNOWN_ITEM_DOMAIN' : 'NON_GROCERY_ITEM_DOMAIN')
  }

  // Validate inner_pack_count strictly (no silent Math.trunc of fractions; no blind NULL->1 for packs)
  const rawPack = offer.inner_pack_count
  let packCount: number | null = null
  if (rawPack !== null && rawPack !== undefined && rawPack !== '') {
    const n = Number(rawPack)
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
      return suppressed('FRACTIONAL_OR_INVALID_PACK_COUNT')
    }
    packCount = n
  }

  const priceBasis = resolveOfferPriceBasis(offer)
  if (priceBasis === 'unknown') {
    return suppressed('UNKNOWN_PRICE_BASIS')
  }
  if (priceBasis === 'buy_x_get_y_checkout') {
    return suppressed('AMBIGUOUS_BXGY_CHECKOUT')
  }
  if (!UNIT_PRICE_ELIGIBLE_PRICE_BASES.has(priceBasis)) {
    return suppressed('UNSUPPORTED_PRICE_BASIS')
  }
  if (priceBasis === 'buy_n' && !retailerCheckoutMultibuyQty) {
    return suppressed('MISSING_CHECKOUT_MULTIBUY_QTY')
  }

  const saleUnitType = normalizeMeasurementUnitCode(offer.sale_unit_type)
  if (saleUnitType === 'unknown') {
    return suppressed('UNKNOWN_SALE_UNIT')
  }
  if (offer.sale_unit_type && !isSupportedCanonicalUnitCode(offer.sale_unit_type)) {
    return suppressed('UNSUPPORTED_SALE_UNIT')
  }

  if ((saleUnitType === 'pack' || priceBasis === 'per_pack') && packCount === null) {
    return suppressed('MISSING_PACK_COUNT_ON_PACK')
  }

  const isPerWeightOrLoose = resolveIsPerWeightOrLooseCommodity(offer)

  // Validate checkout multiplier strictly: unknown stays unknown, valid multibuy >= 2 divides promoPrice, non-multibuy = 1
  if (!isPerWeightOrLoose && (priceBasis === 'buy_n' || priceBasis === 'multi_buy_checkout') && !retailerCheckoutMultibuyQty) {
    return suppressed('UNKNOWN_CHECKOUT_REQUIREMENT')
  }
  const checkoutMultiplier =
    retailerCheckoutMultibuyQty != null && retailerCheckoutMultibuyQty >= 2 ? retailerCheckoutMultibuyQty : 1

  // Parse individual content measurement strictly
  const eachVal = offer.each_size_value != null && offer.each_size_value !== '' ? Number(offer.each_size_value) : null
  if (eachVal !== null && (!Number.isFinite(eachVal) || eachVal <= 0)) {
    return suppressed('NON_POSITIVE_SIZE_VALUE')
  }
  const eachUnitNorm = normalizeMeasurementUnitCode(offer.each_size_unit)
  if (offer.each_size_unit && !isSupportedCanonicalUnitCode(offer.each_size_unit)) {
    return suppressed('UNSUPPORTED_MEASUREMENT_UNIT')
  }
  const eachUnit = eachUnitNorm as CanonicalUnitCode | null

  // Parse optional total_content and fail if contradictory
  const totalVal = offer.total_content_value != null && offer.total_content_value !== '' ? Number(offer.total_content_value) : null
  if (totalVal !== null && (!Number.isFinite(totalVal) || totalVal <= 0)) {
    return suppressed('INVALID_TOTAL_CONTENT')
  }
  const totalUnitNorm = normalizeMeasurementUnitCode(offer.total_content_unit)
  if (offer.total_content_unit && !isSupportedCanonicalUnitCode(offer.total_content_unit)) {
    return suppressed('UNSUPPORTED_TOTAL_UNIT')
  }
  const totalUnit = totalUnitNorm as CanonicalUnitCode | null

  // Reject contradictory indivisible flag combined with explicit loose commodity basis
  if (
    offer.is_indivisible_sale_unit === true &&
    (priceBasis === 'per_kg' || priceBasis === 'per_liter' || saleUnitType === 'kg' || saleUnitType === 'liter')
  ) {
    return suppressed('CONFLICTING_INDIVISIBLE_AND_LOOSE_BASIS')
  }

  // Establish pack count ONLY from explicit count or reliable single-unit semantics (never blind packCount ?? 1)
  const combinedPackHintText = normalizeArabicDigitsForMath(
    `${offer.titleEn || offer.title_en || ''} ${offer.titleAr || offer.title_ar || ''} ${offer.sizeOrWeight || ''} ${offer.size_text || ''}`
  )
  const hasExplicitMultiPackHint = /\b\d+\s*[x×]\s*\d+|\bpack\s*of\s*\d+\b|\b\d+\s*-?\s*pack\b|\bcarton\b|كرتون/i.test(
    combinedPackHintText
  )
  const hasReliableSingleUnitSemantics =
    !isPerWeightOrLoose &&
    packCount === null &&
    (saleUnitType === 'piece' || saleUnitType === 'box' || saleUnitType === 'tray') &&
    offer.is_indivisible_sale_unit !== false &&
    (priceBasis === 'each' ||
      priceBasis === 'per_package' ||
      priceBasis === 'buy_n' ||
      priceBasis === 'multi_buy_checkout' ||
      priceBasis === 'factory_packaged_bonus') &&
    eachVal !== null &&
    eachVal > 0 &&
    eachUnit !== null &&
    !hasExplicitMultiPackHint

  const resolvedPackCount: number | null =
    packCount !== null ? packCount : hasReliableSingleUnitSemantics ? 1 : null

  if (!isPerWeightOrLoose && resolvedPackCount === null) {
    return suppressed('UNKNOWN_PACK_COUNT')
  }

  const duplicateDiscreteCheck = resolveDuplicateDiscreteCountSemantics({
    eachVal,
    eachUnit,
    packCount: resolvedPackCount,
    totalVal,
    totalUnit,
    rawText: [
      offer.titleEn ?? offer.title_en,
      offer.titleAr ?? offer.title_ar,
      offer.sizeOrWeight,
      offer.size_text,
      offer.canonical?.reconciled_v3?.source_card?.raw_text?.size_text
    ]
      .filter(Boolean)
      .join(' ')
  })

  if (duplicateDiscreteCheck.mode === 'ambiguous_suppress') {
    return suppressed('AMBIGUOUS_DUPLICATE_DISCRETE_COUNT')
  }

  const extraValRaw =
    offer.factory_bonus_extra_value != null && offer.factory_bonus_extra_value !== ''
      ? Number(offer.factory_bonus_extra_value)
      : null
  const extraUnitNorm = normalizeMeasurementUnitCode(offer.factory_bonus_extra_unit) as CanonicalUnitCode | null
  const extraDim =
    extraValRaw != null && Number.isFinite(extraValRaw) && extraValRaw > 0 && extraUnitNorm
      ? toDimensionBase(extraValRaw, extraUnitNorm)
      : null

  // Validate total_content against each_size and resolvedPackCount
  if (eachVal !== null && eachUnit && totalVal !== null && totalUnit) {
    const eachDim = toDimensionBase(eachVal, eachUnit)
    const totalDim = toDimensionBase(totalVal, totalUnit)
    if (eachDim && totalDim) {
      if (eachDim.dim !== totalDim.dim || (extraDim && extraDim.dim !== eachDim.dim)) {
        return suppressed('CONFLICTING_MEASUREMENT_DIMENSIONS')
      }
      if (resolvedPackCount !== null) {
        const expectedTotal = eachDim.base * resolvedPackCount
        const ratioDiff = Math.abs(totalDim.base - expectedTotal) / Math.max(totalDim.base, expectedTotal)
        const bonusIncludedCount =
          factoryBonusPaidQty != null && factoryBonusFreeQty != null ? factoryBonusPaidQty + factoryBonusFreeQty : null
        const expectedBonusTotal = extraDim
          ? eachDim.base * (factoryBonusPaidQty ?? resolvedPackCount) + extraDim.base
          : bonusIncludedCount
            ? eachDim.base * bonusIncludedCount
            : expectedTotal
        const bonusRatioDiff = Math.abs(totalDim.base - expectedBonusTotal) / Math.max(totalDim.base, expectedBonusTotal)
        const additiveText = [
          offer.sizeOrWeight,
          offer.free_units_text,
          offer.canonical?.reconciled_v3?.source_card?.raw_text?.size_text
        ]
          .filter(Boolean)
          .join(' ')
        const additiveParsed = parseAdditiveBonusExpression(additiveText)
        const additiveMatches =
          Boolean(extraDim && bonusRatioDiff <= 0.05) ||
          Boolean(
            additiveParsed &&
              Math.abs(totalDim.base - (expectedTotal + additiveParsed.bonusBaseValue)) / Math.max(totalDim.base, 1) <= 0.05
          )
        if (ratioDiff > 0.05 && bonusRatioDiff > 0.05 && !additiveMatches) {
          return suppressed('CONFLICTING_PACK_VS_TOTAL_MEASUREMENTS')
        }
      }
    } else if (eachUnit !== totalUnit) {
      return suppressed('CONFLICTING_COUNT_UNITS')
    } else if (duplicateDiscreteCheck.mode === 'single_pack_deduplicated') {
      if (Math.abs(totalVal - eachVal) > 0.01) {
        return suppressed('CONFLICTING_PACK_VS_TOTAL_COUNTS')
      }
    } else if (resolvedPackCount !== null) {
      const expectedCount = eachVal * resolvedPackCount
      const countDiff = Math.abs(totalVal - expectedCount) / Math.max(totalVal, expectedCount)
      const bonusIncludedCount =
        factoryBonusPaidQty != null && factoryBonusFreeQty != null ? factoryBonusPaidQty + factoryBonusFreeQty : null
      const expectedBonusTotal = bonusIncludedCount ? eachVal * bonusIncludedCount : expectedCount
      const bonusCountDiff = Math.abs(totalVal - expectedBonusTotal) / Math.max(totalVal, expectedBonusTotal)
      if (countDiff > 0.05 && bonusCountDiff > 0.05) {
        return suppressed('CONFLICTING_PACK_VS_TOTAL_COUNTS')
      }
    }
  }

  // Ambiguous promotional bonus wording without verified quantities or total weight/count -> suppress
  if (typeof offer.free_units_text === 'string' && offer.free_units_text.trim()) {
    const hasBonusText = /(?:free|bonus|%|\+|مجان|مجانا|مجاناً|هدية)/i.test(offer.free_units_text)
    if (hasBonusText && (factoryBonusPaidQty == null || factoryBonusFreeQty == null) && totalVal == null) {
      return suppressed('AMBIGUOUS_BONUS_MECHANICS')
    }
  }

  // Loose per-kg / per-liter commodity (NO single indivisible retail SKU exists -> effectivePricePerRetailUnit MUST stay null)
  if (isPerWeightOrLoose) {
    if (packCount !== null && packCount > 1) {
      return suppressed('CONFLICTING_PACK_ON_LOOSE_COMMODITY')
    }
    if (checkoutMultiplier > 1) {
      return suppressed('CONFLICTING_CHECKOUT_MULTIBUY_ON_LOOSE_COMMODITY')
    }
    if (factoryBonusPaidQty !== null || factoryBonusFreeQty !== null) {
      return suppressed('CONFLICTING_BONUS_ON_LOOSE_COMMODITY')
    }

    const isExplicitPerKg = priceBasis === 'per_kg'
    const isExplicitPerLiter = priceBasis === 'per_liter'
    const isVolLoose = isExplicitPerLiter || saleUnitType === 'liter' || (!isExplicitPerKg && eachUnit === 'liter')
    const baseUnit: CanonicalUnitCode = isVolLoose ? 'liter' : 'kg'

    // Dimension consistency guard for loose commodities
    if (
      (isExplicitPerKg && (saleUnitType === 'liter' || saleUnitType === 'pack' || eachUnit === 'liter' || eachUnit === 'ml' || totalUnit === 'liter' || totalUnit === 'ml')) ||
      (isExplicitPerLiter && (saleUnitType === 'kg' || saleUnitType === 'pack' || eachUnit === 'kg' || eachUnit === 'g' || totalUnit === 'kg' || totalUnit === 'g'))
    ) {
      return suppressed('CONFLICTING_LOOSE_COMMODITY_DIMENSION')
    }

    // Explicit per-kg / per-liter advertised price is already quoted per 1 kg / 1 L (never divide by unrelated package/checkout counts)
    let rawDivisor = 1
    if (!isExplicitPerKg && !isExplicitPerLiter) {
      if (eachVal != null && eachVal > 0 && eachUnit) {
        if (baseUnit === 'kg' && (eachUnit === 'kg' || eachUnit === 'g')) {
          rawDivisor = eachUnit === 'g' ? eachVal / 1000 : eachVal
        } else if (baseUnit === 'liter' && (eachUnit === 'liter' || eachUnit === 'ml')) {
          rawDivisor = eachUnit === 'ml' ? eachVal / 1000 : eachVal
        } else {
          return suppressed('CONFLICTING_LOOSE_MEASUREMENT_UNIT')
        }
      } else if (saleUnitType !== 'kg' && saleUnitType !== 'liter') {
        return suppressed('MISSING_LOOSE_MEASUREMENT')
      }
    }

    const uPrice = round4(promoPrice / rawDivisor)
    return {
      unitPrice: uPrice,
      unitPriceUnit: baseUnit,
      basisEstablished: true,
      suppressionReason: null,
      effectivePricePerRetailUnit: null,
      comparisonUnitPrice: uPrice,
      comparisonDenominatorQty: 1,
      comparisonDenominatorUnit: baseUnit,
      retailerCheckoutMultibuyQty,
      factoryBonusPaidQty,
      factoryBonusFreeQty
    }
  }

  const effectivePackCount = resolvedPackCount!
  const effectivePricePerRetailUnit = round4(promoPrice / checkoutMultiplier)

  // Compute effective manufacturer retail quantity accounting cleanly for bonus packs without double-counting
  let effectiveRetailContentUnits = effectivePackCount
  if (!extraDim && factoryBonusPaidQty != null && factoryBonusFreeQty != null) {
    const bonusIncludedFlag =
      Boolean(offer.bonus_already_included_in_inner_count) ||
      Boolean(offer.canonical?.promotion?.bonus_already_included_in_inner_count) ||
      packCount === factoryBonusPaidQty + factoryBonusFreeQty
    if (!bonusIncludedFlag && (packCount === null || packCount === factoryBonusPaidQty)) {
      effectiveRetailContentUnits = factoryBonusPaidQty + factoryBonusFreeQty
    }
  }

  const additiveBonusText = [
    offer.sizeOrWeight,
    offer.free_units_text,
    offer.canonical?.reconciled_v3?.source_card?.raw_text?.size_text
  ]
    .filter(Boolean)
    .join(' ')
  const additiveBonusParsed = parseAdditiveBonusExpression(additiveBonusText)

  // Packaged weight -> internal kg (4 decimals) & consumer comparison SAR / 100g
  if (eachVal && eachVal > 0 && (eachUnit === 'kg' || eachUnit === 'g')) {
    const perUnitKg = eachUnit === 'kg' ? eachVal : eachVal / 1000
    const useExplicitTotalWeight =
      totalVal &&
      totalUnit &&
      (totalUnit === 'kg' || totalUnit === 'g') &&
      ((packCount === null && factoryBonusPaidQty != null) ||
        Boolean(extraDim && extraDim.dim === 'mass') ||
        (additiveBonusParsed && additiveBonusParsed.dimension === 'mass'))
    const computedBonusKg =
      extraDim && extraDim.dim === 'mass'
        ? (perUnitKg * effectiveRetailContentUnits + extraDim.base / 1000) * checkoutMultiplier
        : perUnitKg * effectiveRetailContentUnits * checkoutMultiplier
    const totalKg = useExplicitTotalWeight
      ? (totalUnit === 'kg' ? totalVal : totalVal / 1000) * checkoutMultiplier
      : computedBonusKg
    if (totalKg > 0) {
      const perKg = round4(promoPrice / totalKg)
      const per100g = round4(perKg / 10)
      return {
        unitPrice: perKg,
        unitPriceUnit: 'kg',
        basisEstablished: true,
        suppressionReason: null,
        effectivePricePerRetailUnit,
        comparisonUnitPrice: per100g,
        comparisonDenominatorQty: 100,
        comparisonDenominatorUnit: 'g',
        retailerCheckoutMultibuyQty,
        factoryBonusPaidQty,
        factoryBonusFreeQty
      }
    }
  }

  // Packaged volume -> internal liter (4 decimals) & consumer comparison SAR / 100ml
  if (eachVal && eachVal > 0 && (eachUnit === 'liter' || eachUnit === 'ml')) {
    const perUnitLiter = eachUnit === 'liter' ? eachVal : eachVal / 1000
    const useExplicitTotalVol =
      totalVal &&
      totalUnit &&
      (totalUnit === 'liter' || totalUnit === 'ml') &&
      ((packCount === null && factoryBonusPaidQty != null) ||
        Boolean(extraDim && extraDim.dim === 'volume') ||
        (additiveBonusParsed && additiveBonusParsed.dimension === 'volume'))
    const computedBonusLiters =
      extraDim && extraDim.dim === 'volume'
        ? (perUnitLiter * effectiveRetailContentUnits + extraDim.base / 1000) * checkoutMultiplier
        : perUnitLiter * effectiveRetailContentUnits * checkoutMultiplier
    const totalLiters = useExplicitTotalVol
      ? (totalUnit === 'liter' ? totalVal : totalVal / 1000) * checkoutMultiplier
      : computedBonusLiters
    if (totalLiters > 0) {
      const perLiter = round4(promoPrice / totalLiters)
      const per100ml = round4(perLiter / 10)
      return {
        unitPrice: perLiter,
        unitPriceUnit: 'liter',
        basisEstablished: true,
        suppressionReason: null,
        effectivePricePerRetailUnit,
        comparisonUnitPrice: per100ml,
        comparisonDenominatorQty: 100,
        comparisonDenominatorUnit: 'ml',
        retailerCheckoutMultibuyQty,
        factoryBonusPaidQty,
        factoryBonusFreeQty
      }
    }
  }

  // Discrete count units (eggs, diapers, capsules, washes, sheets, rolls, multi-piece packs)
  // NEVER default unknown individual count to 1!
  if (eachVal === null || !eachUnit || !DISCRETE_COUNT_DENOMINATOR_UNITS.has(eachUnit)) {
    return suppressed('MISSING_COUNT_VALUE')
  }
  if (!Number.isInteger(eachVal)) {
    return suppressed('FRACTIONAL_DISCRETE_COUNT')
  }
  const countUnitCandidate: CanonicalUnitCode = eachUnit === 'egg' ? 'piece' : eachUnit
  const unitsPerPack =
    duplicateDiscreteCheck.mode === 'single_pack_deduplicated' && duplicateDiscreteCheck.effectiveUnitsPerRetailPack
      ? duplicateDiscreteCheck.effectiveUnitsPerRetailPack
      : eachVal * effectiveRetailContentUnits
  const totalUnits = unitsPerPack * checkoutMultiplier
  if (totalUnits > 1 || countUnitCandidate !== 'piece') {
    const perCount = round4(promoPrice / totalUnits)
    return {
      unitPrice: perCount,
      unitPriceUnit: countUnitCandidate,
      basisEstablished: true,
      suppressionReason: null,
      effectivePricePerRetailUnit,
      comparisonUnitPrice: perCount,
      comparisonDenominatorQty: 1,
      comparisonDenominatorUnit: countUnitCandidate,
      retailerCheckoutMultibuyQty,
      factoryBonusPaidQty,
      factoryBonusFreeQty
    }
  }

  return suppressed('MISSING_ESSENTIAL_MEASUREMENT')
}

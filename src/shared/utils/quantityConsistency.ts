/**
 * Quantity Consistency Validator
 * 
 * Enforces arithmetic and semantic consistency between:
 * - inner_pack_count
 * - each_size_value / each_size_unit
 * - total_content_value / total_content_unit
 * - quantity_semantics (e.g. manufacturer_multipack, retail_promo_quantity)
 * 
 * Safeguards:
 * - Variable-weight goods (sale_unit_type='kg') are exempt.
 * - Missing/unknown total content (assortments, unstated total) are valid.
 * - Legitimate single-unit retail multibuys are valid.
 * - Catches contradictory quantity/pack fields even on operator-modified offers.
 */

import { parseAdditiveBonusExpression } from './unitEquivalence'

export interface QuantityConsistencyResult {
  isValid: boolean
  code?: 'CONTRADICTORY_QUANTITY_FIELDS' | 'CONTRADICTORY_MULTIPACK_SEMANTICS'
  reason?: string
}

export function validateOfferQuantityConsistency(offer: {
  inner_pack_count?: number | null
  each_size_value?: number | null
  each_size_unit?: string | null
  total_content_value?: number | null
  total_content_unit?: string | null
  sale_unit_type?: string | null
  sizeOrWeight?: string | null
  titleEn?: string | null
  titleAr?: string | null
  quantity_semantics?: string | null
  assortment_status?: string | null
  is_per_weight_pricing?: boolean | null
  factory_bonus_extra_value?: number | null
  factory_bonus_extra_unit?: string | null
  free_units_text?: string | null
  canonical?: any
}): QuantityConsistencyResult {
  // 1. Variable-weight goods (e.g. per-kg produce, butchery, deli, fish) are exempt
  const isKg =
    (offer.sale_unit_type || '').toLowerCase() === 'kg' ||
    offer.is_per_weight_pricing === true
  if (isKg) {
    return { isValid: true }
  }

  // 1b. Assortments / multi-variant offers are exempt from strict single-SKU pack arithmetic
  const anyOffer = offer as any
  const assortmentStatus =
    offer.assortment_status ||
    anyOffer.canonical?.assortment?.status ||
    anyOffer.canonical?.assortment?.composition_type
  const isAssortment =
    assortmentStatus === 'unsplit_assortment' ||
    assortmentStatus === 'multiple_variants' ||
    assortmentStatus === 'assorted' ||
    /assorted|assortment|متنوع|مشكل/i.test(offer.sizeOrWeight || '') ||
    /assorted|assortment|نكهات متنوعة/i.test(offer.titleEn || anyOffer.titleEn || '') ||
    /متنوع|مشكل/i.test(offer.titleAr || anyOffer.titleAr || '')

  const isHeterogeneousBonus =
    Boolean(anyOffer.is_heterogeneous_bundle) ||
    Boolean(anyOffer.canonical?.price_terms?.is_heterogeneous_bundle) ||
    Boolean(anyOffer.canonical?.quantity_semantics?.is_heterogeneous_bundle)

  if (isAssortment || isHeterogeneousBonus) {
    return { isValid: true }
  }

  // 2. Legitimate unknown total content or unknown unit size (e.g. multi-variant assortments)
  if (offer.total_content_value === null || offer.total_content_value === undefined) {
    return { isValid: true }
  }
  if (offer.each_size_value === null || offer.each_size_value === undefined) {
    return { isValid: true }
  }

  if (
    offer.inner_pack_count !== null &&
    offer.inner_pack_count !== undefined &&
    (!Number.isFinite(Number(offer.inner_pack_count)) ||
      Number(offer.inner_pack_count) <= 0 ||
      !Number.isInteger(Number(offer.inner_pack_count)))
  ) {
    return {
      isValid: false,
      code: 'CONTRADICTORY_QUANTITY_FIELDS',
      reason: `Invalid non-integer inner_pack_count: ${offer.inner_pack_count}.`
    }
  }

  const innerPack =
    offer.inner_pack_count != null && Number(offer.inner_pack_count) > 0
      ? Number(offer.inner_pack_count)
      : 1
  const eachVal = Number(offer.each_size_value)
  const totalVal = Number(offer.total_content_value)

  if (!Number.isFinite(eachVal) || !Number.isFinite(totalVal) || eachVal <= 0 || totalVal <= 0) {
    return { isValid: true }
  }

  const eachUnit = (offer.each_size_unit || '').toLowerCase().trim()
  const totalUnit = (offer.total_content_unit || offer.each_size_unit || '').toLowerCase().trim()

  const isG = (u: string) => u === 'g' || u === 'gm' || u === 'gms' || u === 'gram' || u === 'grams'
  const isKgUnit = (u: string) => u === 'kg' || u === 'kilo' || u === 'kilogram' || u === 'kilograms'
  const isMl = (u: string) => u === 'ml' || u === 'milliliter' || u === 'millilitre' || u === 'мл'
  const isCountUnit = (u: string) =>
    u === 'pcs' || u === 'pc' || u === 'piece' || u === 'pieces' || u === 'egg' || u === 'eggs' || u === 'each'
  const isL = (u: string) => u === 'l' || u === 'ltr' || u === 'lt' || u === 'liter' || u === 'litre' || u === 'liters'
  const isDimensionalLengthUnit = (u: string) =>
    ['cm', 'mm', 'm', 'meter', 'meters', 'in', 'inch', 'inches', 'ft', 'سم', 'ملم', 'ملمتر', 'متر', 'بوصة'].includes(u)

  // Convert to common base if units differ (g vs kg, ml vs l/liter)
  let eachBase = eachVal
  let totalBase = totalVal
  if ((isG(eachUnit) || isKgUnit(eachUnit)) && (isG(totalUnit) || isKgUnit(totalUnit))) {
    if (isKgUnit(eachUnit)) eachBase = eachVal * 1000
    if (isKgUnit(totalUnit)) totalBase = totalVal * 1000
  } else if ((isMl(eachUnit) || isL(eachUnit)) && (isMl(totalUnit) || isL(totalUnit))) {
    if (isL(eachUnit)) eachBase = eachVal * 1000
    if (isL(totalUnit)) totalBase = totalVal * 1000
  } else if (
    eachUnit !== totalUnit &&
    !(isCountUnit(eachUnit) && isCountUnit(totalUnit)) &&
    !(isDimensionalLengthUnit(eachUnit) && isDimensionalLengthUnit(totalUnit))
  ) {
    return {
      isValid: false,
      code: 'CONTRADICTORY_QUANTITY_FIELDS',
      reason: `Contradictory measurement dimensions: each_size_unit="${eachUnit}" vs total_content_unit="${totalUnit}".`
    }
  }

  // Cookware, bedding, and general merchandise sets report summed or paired dimensions (e.g. 20cm + 26cm = 46cm),
  // not uniform mass/volume multiplication (inner_pack_count * each_size = total_content).
  if (
    (isDimensionalLengthUnit(eachUnit) && isDimensionalLengthUnit(totalUnit)) ||
    (offer.sale_unit_type || '').toLowerCase() === 'set'
  ) {
    return { isValid: true }
  }

  // 3. Arithmetic consistency check: inner_pack_count * eachBase must match totalBase (within 5% margin)
  // Also allow explicit same-dimension additive bonus (e.g. "2x1.5L+500ml" => 2*1500 + 500 = 3500ml)
  const expectedTotal = innerPack * eachBase
  const diff = Math.abs(expectedTotal - totalBase)
  const maxVal = Math.max(expectedTotal, totalBase)

  if (maxVal > 0 && diff / maxVal > 0.05) {
    const extraVal = Number(anyOffer.factory_bonus_extra_value)
    const extraUnit = String(anyOffer.factory_bonus_extra_unit || '').toLowerCase().trim()
    if (Number.isFinite(extraVal) && extraVal > 0 && extraUnit) {
      let extraBase = extraVal
      if ((isG(eachUnit) || isKgUnit(eachUnit)) && isKgUnit(extraUnit)) extraBase = extraVal * 1000
      else if ((isMl(eachUnit) || isL(eachUnit)) && isL(extraUnit)) extraBase = extraVal * 1000
      if (Math.abs(expectedTotal + extraBase - totalBase) / Math.max(totalBase, 1) <= 0.05) {
        return { isValid: true }
      }
    }
    const rawBonusText = [
      offer.sizeOrWeight,
      anyOffer.free_units_text,
      anyOffer.canonical?.reconciled_v3?.source_card?.raw_text?.size_text
    ]
      .filter(Boolean)
      .join(' ')
    const additive = parseAdditiveBonusExpression(rawBonusText)
    if (additive && Math.abs(expectedTotal + additive.bonusBaseValue - totalBase) / Math.max(totalBase, 1) <= 0.05) {
      return { isValid: true }
    }
    return {
      isValid: false,
      code: 'CONTRADICTORY_QUANTITY_FIELDS',
      reason: `Contradictory quantity fields: inner_pack_count (${innerPack}) * each_size_value (${eachVal}${eachUnit}) = ${expectedTotal}${eachUnit}, but total_content_value is ${totalVal}${totalUnit}.`
    }
  }

  // 4. Multipack semantics check: manufacturer_multipack cannot have innerPack=1 when total > each
  if (
    offer.quantity_semantics === 'manufacturer_multipack' &&
    innerPack === 1 &&
    totalBase > eachBase * 1.05
  ) {
    return {
      isValid: false,
      code: 'CONTRADICTORY_MULTIPACK_SEMANTICS',
      reason: `Contradictory multipack semantics: offer has quantity_semantics='manufacturer_multipack' with total_content_value (${totalVal}) > each_size_value (${eachVal}), but inner_pack_count is 1.`
    }
  }

  return { isValid: true }
}

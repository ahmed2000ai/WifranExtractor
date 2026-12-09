import type { WprNewProductV2 } from '../../shared/types/productResolutionV2'

export function normWprToken(v: string | null | undefined): string {
  if (!v || typeof v !== 'string') return ''
  return v
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u064B-\u065F\u0670]/g, '')
    .replace(/ـ/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function normWprCompact(v: string | null | undefined): string {
  return normWprToken(v).replace(/\s+/g, '')
}

export function canonicalWprUnitNorm(
  val: number | null | undefined,
  unit: string | null | undefined
): { value: number | null; unit: string | null } {
  if (val == null || !Number.isFinite(Number(val)) || !unit) return { value: null, unit: null }
  const u = normWprToken(unit)
  const n = Number(val)
  if (['kg', 'kgs', 'kilogram', 'kilograms', 'كجم', 'كغ', 'كيلو'].includes(u)) {
    return { value: Number((n * 1000).toFixed(6)), unit: 'g' }
  }
  if (['g', 'gm', 'gms', 'gram', 'grams', 'غ', 'جم', 'جرام', 'غرام'].includes(u)) {
    return { value: Number(n.toFixed(6)), unit: 'g' }
  }
  if (['mg', 'milligram', 'milligrams', 'ملغ'].includes(u)) {
    return { value: Number((n * 0.001).toFixed(6)), unit: 'g' }
  }
  if (['l', 'lt', 'ltr', 'liter', 'liters', 'litre', 'litres', 'لتر', 'لترات'].includes(u)) {
    return { value: Number((n * 1000).toFixed(6)), unit: 'ml' }
  }
  if (['ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres', 'مل', 'مليلتر', 'ملليلتر'].includes(u)) {
    return { value: Number(n.toFixed(6)), unit: 'ml' }
  }
  if (['pc', 'pcs', 'piece', 'pieces', 'حبة', 'حبات', 'قطعة', 'قطع'].includes(u)) {
    return { value: Number(n.toFixed(6)), unit: 'piece' }
  }
  return { value: n, unit: u }
}

const ATTRIBUTE_ALIAS_MAP: Record<string, string> = {
  origin: 'origin_country',
  country_of_origin: 'origin_country',
  country_origin: 'origin_country',
  meat_cut: 'cut',
  fish_cut: 'cut',
  size_grade: 'grade'
}

const MATERIAL_DISTINGUISHING_ATTR_KEYS = new Set([
  'fat_content',
  'origin_country',
  'cut',
  'grade',
  'formulation',
  'flavor',
  'scent',
  'fragrance',
  'sugar_free',
  'caffeine_free',
  'organic',
  'lactose_free',
  'decaf',
  'roasted',
  'salted',
  'unsalted',
  'wattage',
  'voltage',
  'capacity',
  'capacity_l',
  'storage_gb',
  'ram_gb',
  'screen_size',
  'color',
  'model',
  'packaging_material',
  'spf'
])

export function normalizeWprAttributesMap(
  attrs: Record<string, any> | null | undefined
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!attrs || typeof attrs !== 'object') return out
  for (const [rawKey, rawVal] of Object.entries(attrs)) {
    if (rawVal === null || rawVal === undefined || String(rawVal).trim() === '') continue
    const k = ATTRIBUTE_ALIAS_MAP[rawKey] || rawKey
    if (typeof rawVal === 'string') out[k] = normWprToken(rawVal)
    else if (typeof rawVal === 'boolean') out[k] = rawVal ? 'true' : 'false'
    else if (typeof rawVal === 'number' && Number.isFinite(rawVal)) out[k] = String(rawVal)
    else out[k] = normWprToken(String(rawVal))
  }
  return out
}

export function buildStrictWprIdentityKey(np: {
  identity_type: string
  brand_key: string
  name_en: string | null
  name_ar: string | null
  variant_en?: string | null
  variant_ar?: string | null
  size_value?: number | null
  size_unit?: string | null
  pack_count?: number | null
  packaging?: string | null
  package_form?: string | null
  model?: string | null
  sale_unit_type?: string | null
  attributes?: Record<string, any> | null
}): string {
  const normSize = canonicalWprUnitNorm(np.size_value, np.size_unit)
  const normAttrs = normalizeWprAttributesMap(np.attributes)
  const attrPairs = Object.entries(normAttrs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')

  return [
    np.identity_type,
    np.brand_key || 'unknown',
    normWprToken(np.name_en),
    normWprToken(np.name_ar),
    normWprToken(np.variant_en),
    normWprToken(np.variant_ar),
    normSize.value != null ? String(normSize.value) : 'null',
    normSize.unit || 'null',
    np.pack_count != null ? String(np.pack_count) : 'null',
    np.packaging || 'unknown',
    normWprToken(np.package_form),
    normWprCompact(np.model),
    normWprToken(np.sale_unit_type),
    attrPairs
  ].join('|')
}

export interface WprIdentityCandidateFields {
  quality: string | null | undefined
  identityType?: string | null
  brandId?: string | null
  brandName?: string | null
  unbranded?: boolean
  nameEn?: string | null
  nameAr?: string | null
  variant?: string | null
  sizeValue?: number | null
  sizeUnit?: string | null
  packCount?: number | null
  packagingType?: string | null
  packageForm?: string | null
  modelNumber?: string | null
  saleUnitType?: string | null
  fatContent?: string | null
  attributes?: Record<string, any> | null
}

/**
 * Shared strict compatibility checker used identically by WPR reconciliation AND final publication reuse.
 * Prevents merging distinct models, formulations, origins, packaging configurations, or provisional identities.
 */
export function areCatalogRowAndWprIdentityCompatible(
  dbProd: Record<string, any>,
  candidate: WprIdentityCandidateFields,
  resolvedBrandId: string | null
): boolean {
  // Never merge provisional identities into existing catalog or vice versa
  if (candidate.quality !== 'supported') return false
  const modStatus = String(dbProd.moderation_status ?? dbProd.verification_status ?? 'clear').toLowerCase()
  if (dbProd.is_active === false || modStatus === 'rejected' || modStatus === 'disputed') return false
  if (dbProd.identity_quality === 'provisional') return false

  // Identity type check when catalog row specifies one
  if (candidate.identityType && dbProd.identity_type && dbProd.identity_type !== candidate.identityType) {
    return false
  }

  // Brand check
  if (resolvedBrandId && dbProd.brand_id && String(dbProd.brand_id) !== String(resolvedBrandId)) return false
  if (!resolvedBrandId && !candidate.unbranded && (candidate.brandName || '').trim()) {
    if (!dbProd.brand_name) return false
    if (normWprCompact(candidate.brandName) !== normWprCompact(dbProd.brand_name)) return false
  }
  if (candidate.brandName && !candidate.unbranded && !dbProd.brand_id && !dbProd.brand_name) return false

  // Bilingual names check
  const enMatch =
    Boolean(candidate.nameEn && dbProd.name_en) &&
    normWprToken(candidate.nameEn) === normWprToken(dbProd.name_en)
  const arMatch =
    Boolean(candidate.nameAr && dbProd.name_ar) &&
    normWprToken(candidate.nameAr) === normWprToken(dbProd.name_ar)
  if (!enMatch && !arMatch) return false
  if (candidate.nameEn && dbProd.name_en && !enMatch) return false
  if (candidate.nameAr && dbProd.name_ar && !arMatch) return false

  // Variant check
  const candVar = normWprToken(candidate.variant)
  const dbVar = normWprToken(dbProd.variant_or_flavor)
  if (candVar !== dbVar) return false

  // Model number check (crucial for electronics / non-grocery models)
  const dbAttrs = normalizeWprAttributesMap({
    ...(dbProd.category_attributes && typeof dbProd.category_attributes === 'object' ? dbProd.category_attributes : {}),
    ...(dbProd.fat_content ? { fat_content: dbProd.fat_content } : {})
  })
  const candAttrs = normalizeWprAttributesMap({
    ...(candidate.attributes && typeof candidate.attributes === 'object' ? candidate.attributes : {}),
    ...(candidate.fatContent ? { fat_content: candidate.fatContent } : {})
  })

  const candModel = normWprCompact(candidate.modelNumber || candAttrs.model)
  const dbModel = normWprCompact(dbProd.model_number || dbAttrs.model)
  if (candModel !== dbModel) return false

  // Package form check (jar vs pouch vs carton vs can)
  const candForm = normWprToken(candidate.packageForm)
  const dbForm = normWprToken(dbProd.package_form || dbProd.product_form)
  if ((candForm || dbForm) && candForm !== dbForm) return false

  // Manufacturer packaging type check (individual vs manufacturer_multipack vs manufacturer_bonus)
  const candPkg = normWprToken(candidate.packagingType)
  const dbPkg = normWprToken(dbProd.packaging_type)
  if (candPkg && candPkg !== 'unknown' && dbPkg && dbPkg !== 'unknown' && candPkg !== dbPkg) {
    return false
  }

  // Sale unit check
  const candSale = normWprToken(candidate.saleUnitType)
  const dbSale = normWprToken(dbProd.sale_unit_type)
  if (candSale && candSale !== 'unknown' && dbSale && dbSale !== 'unknown' && candSale !== dbSale) {
    return false
  }

  // Size & Pack compatibility
  const candSize = canonicalWprUnitNorm(candidate.sizeValue, candidate.sizeUnit)
  const dbSize = canonicalWprUnitNorm(
    dbProd.each_size_value != null ? Number(dbProd.each_size_value) : null,
    dbProd.each_size_unit
  )
  if (candSize.value !== dbSize.value || candSize.unit !== dbSize.unit) return false
  if ((candidate.packCount ?? 1) !== (dbProd.inner_pack_count ?? 1)) return false

  // Material distinguishing attributes must match cleanly and never contradict across formulation/origin/specs
  const allAttrKeys = new Set([...Object.keys(candAttrs), ...Object.keys(dbAttrs)])
  for (const key of allAttrKeys) {
    const cv = candAttrs[key]
    const dv = dbAttrs[key]
    if (cv && dv && cv !== dv) return false
    if (MATERIAL_DISTINGUISHING_ATTR_KEYS.has(key) && Boolean(cv) !== Boolean(dv)) {
      return false
    }
  }

  return true
}

export function newProductV2ToIdentityFields(np: WprNewProductV2): WprIdentityCandidateFields {
  return {
    quality: np.quality,
    identityType: np.identity_type,
    brandId: np.brand_id,
    brandName: np.brand_en || np.brand_ar || null,
    unbranded: np.unbranded,
    nameEn: np.name_en,
    nameAr: np.name_ar,
    variant: np.variant_en || np.variant_ar || null,
    sizeValue: np.size_value,
    sizeUnit: np.size_unit,
    packCount: np.pack_count,
    packagingType: np.packaging,
    packageForm: np.package_form,
    modelNumber: np.model,
    saleUnitType: np.sale_unit_type,
    fatContent: typeof np.attributes?.fat_content === 'string' ? np.attributes.fat_content : null,
    attributes: np.attributes
  }
}

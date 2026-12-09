/**
 * Positive consumer image rights-basis eligibility policy (WPR-007B-R1).
 *
 * Consumer-visible product and display images must carry an explicitly
 * recognized, acceptable rights basis in addition to approval/rights-clearance
 * flags. Legacy leaflet crops, auto-detected crops, and arbitrary unknown
 * rights-basis strings are rejected.
 */

export const ALLOWED_PRODUCT_IMAGE_RIGHTS_BASES = [
  'operator_manual_verified',
  'operator_replaced_image',
  'existing_verified_catalog_image',
  'staged_product_image_reuse',
  'manufacturer_official',
  'brand_official',
  'licensed_stock',
  'retailer_cleared',
  'csv_enrichment_verified'
] as const

export const ALLOWED_DISPLAY_IMAGE_RIGHTS_BASES = [
  'operator_manual_verified',
  'operator_replaced_image',
  'licensed_stock',
  'generated_illustration',
  'generic_library',
  'operator_verified_display_image',
  'retailer_cleared',
  'csv_enrichment_verified'
] as const

const ALLOWED_PRODUCT_IMAGE_RIGHTS_BASIS_SET = new Set<string>(ALLOWED_PRODUCT_IMAGE_RIGHTS_BASES)
const ALLOWED_DISPLAY_IMAGE_RIGHTS_BASIS_SET = new Set<string>(ALLOWED_DISPLAY_IMAGE_RIGHTS_BASES)

export function normalizeImageRightsBasis(rightsBasis: unknown): string {
  return typeof rightsBasis === 'string' ? rightsBasis.trim() : ''
}

export function isAllowedProductImageRightsBasis(rightsBasis: unknown): boolean {
  const normalized = normalizeImageRightsBasis(rightsBasis)
  return normalized.length > 0 && ALLOWED_PRODUCT_IMAGE_RIGHTS_BASIS_SET.has(normalized)
}

export function isAllowedDisplayImageRightsBasis(rightsBasis: unknown): boolean {
  const normalized = normalizeImageRightsBasis(rightsBasis)
  return normalized.length > 0 && ALLOWED_DISPLAY_IMAGE_RIGHTS_BASIS_SET.has(normalized)
}

import {
  WPR_OUTPUT_SCHEMA_VERSION,
  WPR_TAXONOMY_VERSION,
  type WprInputOfferRecord,
  type WprNewProductV2,
  type WprOutputSummaryV2,
  type WprOutputV2Payload,
  type WprResolutionBatchRecord,
  type WprValidationResult
} from '../../shared/types/productResolutionV2'
import type { WprCatalogSnapshotData } from './wprBatchExportService'
import { parseStrictJsonNoDuplicateKeys } from './pythonCompatibleSerializer'
import {
  getCommonTaxonomyCategory,
  getExpectedPrecedenceTaxonomyId,
  isApprovedTaxonomyId
} from './taxonomyV1Registry'

const VALID_IDENTITY_TYPES = new Set(['packaged_product', 'generic_product', 'non_grocery_product'])
const VALID_PROD_QUALITIES = new Set(['supported', 'provisional'])
const VALID_LINK_QUALITIES = new Set(['supported', 'likely'])
const VALID_STATUSES = new Set(['mapped', 'non_item', 'unidentified'])
const VALID_SCOPES = new Set(['single', 'assortment', 'bundle', 'unknown'])
const VALID_COVERAGES = new Set(['complete', 'partial'])
const VALID_BASES = new Set(['text', 'image'])
const VALID_SIZE_UNITS = new Set(['g', 'ml', 'piece'])
const VALID_PACKAGING = new Set([
  'individual',
  'manufacturer_multipack',
  'manufacturer_bonus',
  'unknown',
  'not_applicable'
])
const VALID_SALE_UNITS = new Set([
  'piece',
  'pack',
  'box',
  'tray',
  'weight',
  'volume',
  'set',
  'unknown'
])

function isNonEmptyText(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

export function parseAndValidateWprOutputJson(params: {
  rawJsonText: string
  batch: WprResolutionBatchRecord
  sourceOffersById?: Map<string, WprInputOfferRecord>
  catalogSnapshot?: WprCatalogSnapshotData | null
}): WprValidationResult & { payload: WprOutputV2Payload | null } {
  const errors: string[] = []
  const warnings: string[] = []

  let parsed: any
  try {
    parsed = parseStrictJsonNoDuplicateKeys<any>(params.rawJsonText)
  } catch (err: any) {
    return {
      valid: false,
      errors: [`INVALID_JSON: ${err?.message || String(err)}`],
      warnings: [],
      recalculatedSummary: null,
      payload: null
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      valid: false,
      errors: ['INVALID_ROOT_TYPE: Resolution result must be a JSON object.'],
      warnings: [],
      recalculatedSummary: null,
      payload: null
    }
  }

  // Reject checkpoints explicitly
  if (typeof parsed.checkpoint_version === 'string' || parsed.schema_version === 'wpr.catalog_checkpoint/2.0') {
    return {
      valid: false,
      errors: [
        `CHECKPOINT_REJECTED: Uploaded file is a Product Resolver checkpoint (${parsed.checkpoint_version || parsed.schema_version}). Please upload the final consolidated "${WPR_OUTPUT_SCHEMA_VERSION}" output JSON.`
      ],
      warnings: [],
      recalculatedSummary: null,
      payload: null
    }
  }

  if (parsed.schema_version !== WPR_OUTPUT_SCHEMA_VERSION) {
    return {
      valid: false,
      errors: [
        `UNSUPPORTED_SCHEMA_VERSION: Expected "${WPR_OUTPUT_SCHEMA_VERSION}", got "${String(parsed.schema_version)}". Old v1.x outputs are incompatible.`
      ],
      warnings: [],
      recalculatedSummary: null,
      payload: null
    }
  }

  if (parsed.job_status !== 'complete') {
    errors.push(`INCOMPLETE_JOB_STATUS: Expected job_status="complete", got "${String(parsed.job_status)}".`)
  }

  if (parsed.batch_id !== params.batch.resBatchId) {
    errors.push(`BATCH_ID_MISMATCH: Expected "${params.batch.resBatchId}", got "${String(parsed.batch_id)}".`)
  }
  if (parsed.taxonomy_version !== WPR_TAXONOMY_VERSION) {
    errors.push(`TAXONOMY_VERSION_MISMATCH: Expected "${WPR_TAXONOMY_VERSION}", got "${String(parsed.taxonomy_version)}".`)
  }
  if (parsed.input_archive_sha256 !== params.batch.inputArchiveSha256) {
    errors.push(`INPUT_ARCHIVE_SHA256_MISMATCH: File archive fingerprint does not match persisted ZIP.`)
  }
  if (parsed.taxonomy_sha256 !== params.batch.taxonomySha256) {
    errors.push(`TAXONOMY_SHA256_MISMATCH: Taxonomy fingerprint does not match Approved Taxonomy v1.0.`)
  }
  if (parsed.normalized_offers_sha256 !== params.batch.normalizedOffersSha256) {
    errors.push(`NORMALIZED_OFFERS_SHA256_MISMATCH: Normalized offers fingerprint mismatch.`)
  }
  if (parsed.catalog_sha256 !== params.batch.catalogSha256) {
    errors.push(`CATALOG_SHA256_MISMATCH: Normalized workspace catalog fingerprint mismatch.`)
  }
  if (parsed.catalog_snapshot_sha256 !== params.batch.catalogSnapshotSha256) {
    errors.push(`CATALOG_SNAPSHOT_SHA256_MISMATCH: Catalog snapshot fingerprint does not match persisted export.`)
  }

  const catalogProdMap = new Map<string, any>()
  if (params.catalogSnapshot) {
    for (const p of params.catalogSnapshot.products) {
      catalogProdMap.set(String(p.id), p)
    }
  } else {
    for (const pid of params.batch.catalogProductIds) {
      catalogProdMap.set(String(pid), { id: pid, is_active: true })
    }
  }
  const catalogBrandIds = new Set<string>(
    (params.catalogSnapshot?.brands || []).map((b) => String(b.id))
  )

  if (!Array.isArray(parsed.new_products)) {
    errors.push('INVALID_NEW_PRODUCTS: new_products must be an array.')
  }
  if (!Array.isArray(parsed.offer_matches)) {
    errors.push('INVALID_OFFER_MATCHES: offer_matches must be an array.')
  }
  if (parsed.existing_product_categories !== undefined && !Array.isArray(parsed.existing_product_categories)) {
    errors.push('INVALID_EXISTING_PRODUCT_CATEGORIES: existing_product_categories must be an array when present.')
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      warnings,
      recalculatedSummary: null,
      payload: null
    }
  }

  const newProductsByRef = new Map<string, WprNewProductV2>()
  for (let i = 0; i < parsed.new_products.length; i++) {
    const np = parsed.new_products[i] as WprNewProductV2
    if (!np || typeof np !== 'object') {
      errors.push(`new_products[${i}]: Must be an object.`)
      continue
    }
    const ref = np.new_ref
    if (!isNonEmptyText(ref) || !/^NEW-\d{6,}$/.test(ref)) {
      errors.push(`new_products[${i}]: Invalid new_ref "${String(ref)}".`)
      continue
    }
    if (newProductsByRef.has(ref)) {
      errors.push(`DUPLICATE_NEW_REF: Duplicate new_ref "${ref}".`)
      continue
    }
    if (!isNonEmptyText(np.name_en) || !isNonEmptyText(np.name_ar)) {
      errors.push(`${ref}: Missing bilingual name_en or name_ar.`)
    }
    if (!VALID_IDENTITY_TYPES.has(np.identity_type)) {
      errors.push(`${ref}: Invalid identity_type "${String(np.identity_type)}".`)
    }
    if (!VALID_PROD_QUALITIES.has(np.quality)) {
      errors.push(`${ref}: Invalid quality "${String(np.quality)}".`)
    }
    if (!isApprovedTaxonomyId(np.category)) {
      errors.push(`${ref}: Unknown category "${String(np.category)}" not in Approved Taxonomy v1.0.`)
    } else {
      const expectedCat = getExpectedPrecedenceTaxonomyId({ nameEn: np.name_en, nameAr: np.name_ar })
      if (expectedCat && np.category !== expectedCat) {
        errors.push(`${ref}: Named-product category precedence requires "${expectedCat}", got "${np.category}".`)
      }
    }
    if (np.unbranded && (isNonEmptyText(np.brand_en) || isNonEmptyText(np.brand_ar))) {
      errors.push(`${ref}: unbranded=true contradicts named brand.`)
    }
    if (np.brand_id !== null && np.brand_id !== undefined && params.catalogSnapshot && !catalogBrandIds.has(String(np.brand_id))) {
      errors.push(`${ref}: Unknown brand_id "${String(np.brand_id)}".`)
    }
    const hasSizeVal = np.size_value !== null && np.size_value !== undefined
    const hasSizeUnit = np.size_unit !== null && np.size_unit !== undefined
    if (hasSizeVal !== hasSizeUnit) {
      errors.push(`${ref}: size_value and size_unit must both be present or both null.`)
    } else if (hasSizeVal) {
      if (typeof np.size_value !== 'number' || !Number.isFinite(np.size_value) || np.size_value <= 0) {
        errors.push(`${ref}: size_value must be finite positive number.`)
      }
      if (!VALID_SIZE_UNITS.has(String(np.size_unit))) {
        errors.push(`${ref}: Invalid normalized size_unit "${String(np.size_unit)}".`)
      }
    }
    if (np.pack_count !== null && np.pack_count !== undefined) {
      if (!Number.isInteger(np.pack_count) || np.pack_count < 1) {
        errors.push(`${ref}: pack_count must be positive integer or null.`)
      }
    }
    const pkg = np.packaging ?? 'unknown'
    if (!VALID_PACKAGING.has(pkg)) {
      errors.push(`${ref}: Invalid packaging "${String(pkg)}".`)
    } else {
      if (pkg === 'individual' && np.pack_count !== 1) errors.push(`${ref}: individual packaging requires pack_count=1.`)
      if (pkg === 'manufacturer_multipack' && (!(typeof np.pack_count === 'number') || np.pack_count <= 1)) {
        errors.push(`${ref}: manufacturer_multipack requires pack_count > 1.`)
      }
      if (pkg === 'manufacturer_bonus' && np.pack_count == null) {
        errors.push(`${ref}: manufacturer_bonus requires known base pack_count.`)
      }
      if (pkg === 'not_applicable' && np.pack_count != null) {
        errors.push(`${ref}: not_applicable packaging requires pack_count=null.`)
      }
    }
    const sale = np.sale_unit_type ?? 'unknown'
    if (!VALID_SALE_UNITS.has(sale)) {
      errors.push(`${ref}: Invalid sale_unit_type "${String(sale)}".`)
    }
    if (np.quality === 'supported') {
      if (sale === 'unknown') {
        errors.push(`${ref}: Supported new product requires known sale_unit_type.`)
      }
      if (np.identity_type === 'packaged_product') {
        if (
          !(isNonEmptyText(np.brand_en) || isNonEmptyText(np.brand_ar) || np.unbranded) ||
          !hasSizeVal ||
          np.pack_count == null ||
          !['individual', 'manufacturer_multipack', 'manufacturer_bonus'].includes(pkg)
        ) {
          errors.push(`${ref}: Supported packaged product requires brand disposition, size, pack_count, and manufacturer packaging.`)
        }
      }
      if (np.identity_type === 'generic_product' && sale === 'weight') {
        if (hasSizeVal || np.pack_count != null || pkg !== 'not_applicable') {
          errors.push(`${ref}: Supported loose weight generic product must not invent fixed size/pack_count.`)
        }
      }
    }
    if (np.attributes && typeof np.attributes === 'object') {
      for (const k of Object.keys(np.attributes)) {
        if (/price|loyalty|retailer|offer_id|promo|gtin|barcode|customer_limit|valid_from|valid_to/i.test(k)) {
          errors.push(`${ref}: Commercial key "${k}" is forbidden inside product attributes.`)
        }
      }
    }
    for (const imgKey of ['image_url', 'imageUrl', 'image_urls', 'product_image_url', 'thumb_url']) {
      if ((np as any)[imgKey] !== undefined && (np as any)[imgKey] !== null) {
        errors.push(`FORBIDDEN_IMAGE_URL: ${ref} contains forbidden product image field "${imgKey}". Product image discovery is out of scope.`)
      }
    }
    newProductsByRef.set(ref, np)
  }

  const expectedIdSet = new Set(params.batch.expectedOfferIds)
  const seenOfferIds = new Set<string>()
  const referencedNewRefs = new Map<string, Set<string>>()
  const existingCatMap = new Map<string, string>()

  let mappedOffers = 0
  let nonItemOffers = 0
  let unidentifiedOffers = 0
  let existingOnlyOffers = 0
  let newOnlyOffers = 0
  let mixedOffers = 0
  let existingLinks = 0
  const distinctExisting = new Set<string>()
  let newLinks = 0
  let supportedLinks = 0
  let likelyLinks = 0
  let partialScopeOffers = 0
  let exactCandidateOffers = 0
  let imageInspectedOffers = 0
  let sourceCorrections = 0

  for (let i = 0; i < parsed.offer_matches.length; i++) {
    const om = parsed.offer_matches[i]
    if (!om || typeof om !== 'object') {
      errors.push(`offer_matches[${i}]: Must be an object.`)
      continue
    }
    const oid = om.id
    if (!isNonEmptyText(oid)) {
      errors.push(`offer_matches[${i}]: Missing offer id.`)
      continue
    }
    if (!expectedIdSet.has(oid)) {
      errors.push(`FOREIGN_OFFER_ID: Offer ID "${oid}" does not belong to persisted batch "${params.batch.resBatchId}".`)
      continue
    }
    if (seenOfferIds.has(oid)) {
      errors.push(`DUPLICATE_OFFER_ID: Duplicate offer decision for "${oid}".`)
      continue
    }
    seenOfferIds.add(oid)

    if (!VALID_STATUSES.has(om.status)) {
      errors.push(`${oid}: Invalid status "${String(om.status)}".`)
      continue
    }
    if (!VALID_SCOPES.has(om.scope)) {
      errors.push(`${oid}: Invalid scope "${String(om.scope)}".`)
    }
    if (!VALID_COVERAGES.has(om.coverage)) {
      errors.push(`${oid}: Invalid coverage "${String(om.coverage)}".`)
    }
    if (!VALID_BASES.has(om.basis)) {
      errors.push(`${oid}: Invalid basis "${String(om.basis)}".`)
    }
    if (!Array.isArray(om.matches)) {
      errors.push(`${oid}: matches must be an array.`)
      continue
    }

    if (om.basis === 'image') imageInspectedOffers++

    if (om.status !== 'mapped') {
      if (om.status === 'non_item') nonItemOffers++
      else unidentifiedOffers++

      if (om.matches.length > 0) {
        errors.push(`${oid}: ${om.status} offer must have empty matches[].`)
      }
      if (om.scope !== 'unknown') {
        errors.push(`${oid}: ${om.status} offer requires scope="unknown", got "${String(om.scope)}".`)
      }
      if (om.coverage !== 'partial') {
        errors.push(`${oid}: ${om.status} offer requires coverage="partial", got "${String(om.coverage)}".`)
      }
      if (!isNonEmptyText(om.note)) {
        errors.push(`${oid}: ${om.status} offer requires a non-empty reason note.`)
      }
      if (om.category !== null && om.category !== undefined && !isApprovedTaxonomyId(om.category)) {
        errors.push(`${oid}: Invalid taxonomy category "${String(om.category)}".`)
      }
      for (const imgKey of ['image_url', 'imageUrl', 'image_urls', 'product_image_url', 'thumb_url']) {
        if ((om as any)[imgKey] !== undefined && (om as any)[imgKey] !== null) {
          errors.push(`FORBIDDEN_IMAGE_URL: ${oid} contains forbidden product image field "${imgKey}".`)
        }
      }
      continue
    }

    for (const imgKey of ['image_url', 'imageUrl', 'image_urls', 'product_image_url', 'thumb_url']) {
      if ((om as any)[imgKey] !== undefined && (om as any)[imgKey] !== null) {
        errors.push(`FORBIDDEN_IMAGE_URL: ${oid} contains forbidden product image field "${imgKey}".`)
      }
    }

    mappedOffers++
    if (om.coverage === 'partial') {
      partialScopeOffers++
      if (!isNonEmptyText(om.note)) {
        errors.push(`${oid}: Partial coverage requires concise note.`)
      }
    }
    if (om.scope === 'unknown' && om.coverage !== 'partial') {
      errors.push(`${oid}: Unknown scope cannot be marked coverage="complete".`)
    }
    if (om.matches.length === 0) {
      errors.push(`${oid}: Mapped offer must contain at least one link in matches[].`)
      continue
    }
    if (om.scope === 'single' && om.matches.length !== 1) {
      errors.push(`${oid}: scope="single" must have exactly 1 match, got ${om.matches.length}.`)
    }

    const srcOffer = params.sourceOffersById?.get(oid)
    const srcSubRefs = new Set((srcOffer?.sub_items || []).map((s) => s.sub_item_ref))
    const explicitMultipleSource =
      srcOffer?.assortment_status === 'explicit_assortment' ||
      srcOffer?.assortment_status === 'visual_multiple_variants' ||
      srcSubRefs.size > 1
    if (explicitMultipleSource && om.scope === 'single') {
      if (om.basis !== 'image' || !isNonEmptyText(om.note)) {
        errors.push(`${oid}: Overriding explicit multi-product source scope with scope="single" requires basis="image" and explanatory note.`)
      }
    }
    const linkCats: string[] = []
    let hasExistingInOffer = false
    let hasNewInOffer = false
    let offerHasExactCandidate = false
    const seenLinkKeys = new Set<string>()
    const distinctTargetTokens = new Set<string>()
    const coveredSubRefs = new Set<string>()

    for (let li = 0; li < om.matches.length; li++) {
      const link = om.matches[li]
      if (!link || typeof link !== 'object') {
        errors.push(`${oid}.matches[${li}]: Must be an object.`)
        continue
      }
      for (const imgKey of ['image_url', 'imageUrl', 'image_urls', 'product_image_url', 'thumb_url']) {
        if ((link as any)[imgKey] !== undefined && (link as any)[imgKey] !== null) {
          errors.push(`FORBIDDEN_IMAGE_URL: ${oid}.matches[${li}] contains forbidden image field "${imgKey}".`)
        }
      }
      const hasProdId = link.product_id !== undefined && link.product_id !== null
      const hasNewRef = link.new_ref !== undefined && link.new_ref !== null
      if (hasProdId === hasNewRef) {
        errors.push(`${oid}.matches[${li}]: Link must specify strictly one of product_id or new_ref.`)
        continue
      }
      if (!isApprovedTaxonomyId(link.category)) {
        errors.push(`${oid}.matches[${li}]: Invalid approved taxonomy category "${String(link.category)}".`)
      } else {
        linkCats.push(link.category)
      }
      if (!VALID_LINK_QUALITIES.has(link.quality)) {
        errors.push(`${oid}.matches[${li}]: Invalid link quality "${String(link.quality)}".`)
      } else if (link.quality === 'supported') {
        supportedLinks++
      } else {
        likelyLinks++
      }

      if (link.quality === 'likely' && !isNonEmptyText(link.note) && !isNonEmptyText(om.note)) {
        errors.push(`${oid}.matches[${li}]: Likely match requires a concise uncertainty note.`)
      }
      if (isNonEmptyText(link.source_correction)) {
        sourceCorrections++
        if (om.basis !== 'image') {
          errors.push(`${oid}.matches[${li}]: source_correction requires basis="image".`)
        }
      }

      if (link.sub !== null && link.sub !== undefined) {
        if (typeof link.sub !== 'string') {
          errors.push(`${oid}.matches[${li}]: sub must be string or null.`)
        } else if (srcOffer && !srcSubRefs.has(link.sub)) {
          errors.push(`${oid}.matches[${li}]: Unknown source sub_item_ref "${link.sub}".`)
        } else {
          coveredSubRefs.add(link.sub)
        }
      } else if (srcSubRefs.size > 1 && link.quality === 'supported' && (om.basis !== 'image' || !isNonEmptyText(om.note))) {
        errors.push(`${oid}.matches[${li}]: Unscoped supported member on multi-item source requires basis="image" and scope note.`)
      }

      if (hasNewRef) {
        hasNewInOffer = true
        newLinks++
        const ref = String(link.new_ref)
        distinctTargetTokens.add(`new:${ref}`)
        const np = newProductsByRef.get(ref)
        if (!np) {
          errors.push(`DANGLING_NEW_REF: ${oid}.matches[${li}] references unknown new_ref "${ref}".`)
        } else {
          if (link.category !== np.category) {
            errors.push(`${oid}.matches[${li}]: Link category "${link.category}" contradicts ${ref} category "${np.category}".`)
          }
          if (np.quality === 'provisional' && link.quality === 'supported') {
            errors.push(`PROVISIONAL_SUPPORTED_FORBIDDEN: ${oid} links provisional "${ref}" with quality="supported" (must be "likely").`)
          }
          if (link.exact_identity_candidate === true && np.quality === 'provisional') {
            errors.push(`EXACT_FLAG_FORBIDDEN: ${oid} sets exact_identity_candidate=true on provisional product "${ref}".`)
          }
        }
        if (!referencedNewRefs.has(ref)) referencedNewRefs.set(ref, new Set())
        referencedNewRefs.get(ref)!.add(oid)
        const dk = `new:${ref}:${link.sub ?? ''}`
        if (seenLinkKeys.has(dk)) errors.push(`${oid}: Duplicate link key ${dk}.`)
        seenLinkKeys.add(dk)
      } else {
        hasExistingInOffer = true
        existingLinks++
        const pidStr = String(link.product_id)
        distinctTargetTokens.add(`existing:${pidStr}`)
        distinctExisting.add(pidStr)
        const prodRow = catalogProdMap.get(pidStr)
        if (!prodRow || prodRow.is_active === false) {
          errors.push(`INVALID_EXISTING_PRODUCT_ID: ${oid} references unknown or inactive product_id "${pidStr}".`)
        } else {
          const prevCat = existingCatMap.get(pidStr)
          if (prevCat && prevCat !== link.category) {
            errors.push(`INCONSISTENT_EXISTING_CATEGORY: Existing product ${pidStr} assigned conflicting categories "${prevCat}" and "${link.category}" within the same batch.`)
          } else if (isApprovedTaxonomyId(link.category)) {
            existingCatMap.set(pidStr, link.category)
          }
          if (
            link.exact_identity_candidate === true &&
            (prodRow.identity_quality === 'provisional' ||
              prodRow.verification_status === 'provisional' ||
              prodRow.moderation_status === 'disputed' ||
              prodRow.moderation_status === 'rejected')
          ) {
            errors.push(`EXACT_FLAG_FORBIDDEN: ${oid} sets exact_identity_candidate=true on provisional catalog product ${pidStr}.`)
          }
        }
        const dk = `existing:${pidStr}:${link.sub ?? ''}`
        if (seenLinkKeys.has(dk)) errors.push(`${oid}: Duplicate link key ${dk}.`)
        seenLinkKeys.add(dk)
      }

      if (link.exact_identity_candidate === true) {
        if (link.quality !== 'supported') {
          errors.push(`EXACT_FLAG_FORBIDDEN: ${oid} sets exact_identity_candidate=true on non-supported link.`)
        }
        if (om.scope !== 'single' || om.coverage !== 'complete') {
          errors.push(`EXACT_FLAG_FORBIDDEN: ${oid} sets exact_identity_candidate=true with scope=${om.scope}, coverage=${om.coverage}.`)
        }
        if (isNonEmptyText(link.source_correction)) {
          errors.push(`EXACT_FLAG_FORBIDDEN: ${oid} sets exact_identity_candidate=true when source_correction is present.`)
        }
        offerHasExactCandidate = true
      }
    }

    if (hasExistingInOffer && hasNewInOffer) mixedOffers++
    else if (hasExistingInOffer) existingOnlyOffers++
    else if (hasNewInOffer) newOnlyOffers++

    if (offerHasExactCandidate) exactCandidateOffers++

    if (linkCats.length === om.matches.length && om.category !== undefined) {
      const expectedCommon = getCommonTaxonomyCategory(linkCats)
      if (om.category !== expectedCommon) {
        errors.push(`${oid}: Offer category "${String(om.category)}" disagrees with common member category "${String(expectedCommon)}".`)
      }
    }

    if (om.coverage === 'complete' && (om.scope === 'assortment' || om.scope === 'bundle')) {
      const missingSubItems = Array.from(srcSubRefs).filter((sRef) => !coveredSubRefs.has(sRef))
      if (srcSubRefs.size > 0 && missingSubItems.length > 0 && (om.basis !== 'image' || !isNonEmptyText(om.note))) {
        errors.push(`${oid}: Complete ${om.scope} omits source sub-item(s) (${missingSubItems.join(', ')}) without basis="image" and explanation.`)
      }
      if (distinctTargetTokens.size < 2 && (om.basis !== 'image' || !isNonEmptyText(om.note))) {
        errors.push(`${oid}: Complete ${om.scope} maps fewer than 2 distinct products without basis="image" and explanation.`)
      }
      if (srcOffer?.is_enumerated_list_complete === false && (om.basis !== 'image' || !isNonEmptyText(om.note))) {
        errors.push(`${oid}: Source enumeration incomplete for complete ${om.scope} without basis="image" and explanation.`)
      }
      const visibleCount = srcOffer?.visible_variant_count
      if (typeof visibleCount === 'number' && visibleCount > distinctTargetTokens.size && (om.basis !== 'image' || !isNonEmptyText(om.note))) {
        errors.push(`${oid}: Mapped fewer distinct products (${distinctTargetTokens.size}) than visible variants (${visibleCount}) without basis="image" and explanation.`)
      }
    }
  }

  for (const expectedId of expectedIdSet) {
    if (!seenOfferIds.has(expectedId)) {
      errors.push(`MISSING_OFFER_ID: Expected offer ID "${expectedId}" is missing from offer_matches[].`)
    }
  }

  for (const [ref, np] of newProductsByRef.entries()) {
    const usedBy = referencedNewRefs.get(ref)
    if (!usedBy || usedBy.size === 0) {
      errors.push(`UNREFERENCED_NEW_PRODUCT: ${ref} in new_products[] is not referenced by any offer link.`)
    } else if (np.quality === 'provisional' && usedBy.size > 1) {
      errors.push(`PROVISIONAL_SCOPE_VIOLATION: Provisional product ${ref} is linked across ${usedBy.size} offers; provisional identities must stay offer-scoped.`)
    }
  }

  // Validate existing_product_categories agrees with offer_matches existing product links
  if (Array.isArray(parsed.existing_product_categories)) {
    const reportedExistingCat = new Map<string, string>()
    for (const row of parsed.existing_product_categories) {
      if (!row || typeof row !== 'object') {
        errors.push('INVALID_EXISTING_PRODUCT_CATEGORY_ENTRY')
        continue
      }
      const pid = String(row.product_id)
      if (!catalogProdMap.has(pid)) {
        errors.push(`INVALID_EXISTING_PRODUCT_CATEGORY_ID: ${pid} not in catalog snapshot.`)
      }
      if (!isApprovedTaxonomyId(row.category)) {
        errors.push(`INVALID_EXISTING_PRODUCT_CATEGORY: "${String(row.category)}" for ${pid}.`)
      }
      if (!['assign', 'confirm', 'change_proposed'].includes(row.action)) {
        errors.push(`INVALID_CATEGORY_ACTION: "${String(row.action)}" for ${pid}.`)
      }
      reportedExistingCat.set(pid, row.category)
    }
    for (const [pid, cat] of existingCatMap.entries()) {
      const rep = reportedExistingCat.get(pid)
      if (rep && rep !== cat) {
        errors.push(`CATEGORY_DISAGREEMENT: Product ${pid} has category "${cat}" in offer_matches vs "${rep}" in existing_product_categories.`)
      }
    }
  }

  const recalculatedSummary: WprOutputSummaryV2 = {
    input_offers: params.batch.offerCount,
    processed_offers: seenOfferIds.size,
    pending_offers: Math.max(0, params.batch.offerCount - seenOfferIds.size),
    mapped_offers: mappedOffers,
    non_item_offers: nonItemOffers,
    unidentified_offers: unidentifiedOffers,
    existing_only_offers: existingOnlyOffers,
    new_only_offers: newOnlyOffers,
    mixed_offers: mixedOffers,
    existing_product_links: existingLinks,
    distinct_existing_products: distinctExisting.size,
    new_product_links: newLinks,
    new_products: newProductsByRef.size,
    supported_new_products: Array.from(newProductsByRef.values()).filter((p) => p.quality === 'supported').length,
    provisional_new_products: Array.from(newProductsByRef.values()).filter((p) => p.quality === 'provisional').length,
    supported_links: supportedLinks,
    likely_links: likelyLinks,
    partial_scope_offers: partialScopeOffers,
    offers_with_exact_identity_candidate: exactCandidateOffers,
    image_inspected_offers: imageInspectedOffers,
    source_identity_corrections: sourceCorrections
  }

  if (parsed.summary && typeof parsed.summary === 'object') {
    for (const key of ['mapped_offers', 'non_item_offers', 'unidentified_offers', 'new_products', 'existing_product_links', 'new_product_links'] as const) {
      if (typeof parsed.summary[key] === 'number' && parsed.summary[key] !== recalculatedSummary[key]) {
        warnings.push(`SUMMARY_DRIFT_OVERRIDDEN: Output summary.${key}=${parsed.summary[key]} differed from independent recalculation (${recalculatedSummary[key]}); using recalculated count.`)
      }
    }
  }

  const valid = errors.length === 0
  return {
    valid,
    errors,
    warnings,
    validatedOfferIds: Array.from(seenOfferIds),
    recalculatedSummary,
    payload: valid ? (parsed as WprOutputV2Payload) : null
  }
}

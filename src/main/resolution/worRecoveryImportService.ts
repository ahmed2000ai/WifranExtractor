import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BatchManifest, UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import type { MatchingProposal, MatchingRunManifest, TemporaryProductGroup } from '../../shared/types/catalogMatching'
import {
  WOR_INPUT_SCHEMA_VERSION,
  WOR_INPUT_SCHEMA_VERSION_1_0,
  WOR_LEGACY_PROMOTION_ONLY_REVIEW_QUESTION,
  WOR_OUTPUT_SCHEMA_VERSION,
  WOR_OUTPUT_SCHEMA_VERSION_1_0,
  WOR_SUPPORTED_ENUMS,
  type WorAction,
  type WorPromotionOnlyReasonCode,
  type WorAppliedOfferOverlay,
  type WorCommercialSnapshot,
  type WorDecision,
  type WorImportPreviewResult,
  type WorImportRecord,
  type WorLocalCloseoutOverlayState,
  type WorNewProduct,
  type WorOutputPayload,
  type WorRecoveryOverlayState,
  type WorRecoverySessionState,
  type WorSourceDecisionOverlay
} from '../../shared/types/offerRecoveryV1'
import { validateOfferQuantityConsistency } from '../../shared/utils/quantityConsistency'
import { detectUnsplitMultiPriceCompoundOffer } from '../../shared/utils/nonCatalogPublicationPolicy'
import {
  detectEnArUnitVolumeConflict,
  normalizeOfferQuantityAndSize,
  revalidateOfferItem
} from '../../shared/utils/offerRevalidation'
import { applyAuthoritativeOfferNormalization } from '../../shared/utils/sharedOfferNormalization'
import { resolveIntraBatchSameProductPriceOverlaps } from '../../shared/utils/intraBatchOverlapPolicy'
import { computeBatchWorkflowState, computeWprSessionDigest } from '../../shared/utils/batchWorkflowState'
import { generateDurableItemAnchor } from '../../shared/utils/sourceIdentityAndDuplicateUtils'
import type { SqlQueryable } from '../db/schemaCompatibilityService'
import { parseStrictJsonNoDuplicateKeys, sha256Hex } from './pythonCompatibleSerializer'
import { readZipBuffer } from './wprZipArchive'
import {
  getApprovedTaxonomyData,
  getExpectedPrecedenceTaxonomyId,
  taxonomyIdToDeterministicUuid
} from './taxonomyV1Registry'
import {
  sharedWprBatchExportService,
  type WprCatalogSnapshotData
} from './wprBatchExportService'
import {
  canonicalWprUnitNorm,
  normWprCompact
} from './wprIdentityCompatibility'
import { loadSystemRuntimeState } from './wprSessionEpochGuard'
import { sharedWorBatchExportService } from './worBatchExportService'

const REQUIRED_TOP_KEYS = [
  'schema_version',
  'batch_id',
  'recovery_id',
  'input_archive_sha256',
  'snapshot',
  'job_status',
  'new_products',
  'decisions'
] as const

const REQUIRED_DECISION_KEYS = [
  'id',
  'revision_sha256',
  'action',
  'reason',
  'evidence',
  'offers',
  'review_question'
] as const

const REQUIRED_OFFER_KEYS = ['source_parts', 'commercial', 'identity'] as const

const REQUIRED_COMMERCIAL_KEYS = [
  'title_en',
  'title_ar',
  'offer_price',
  'original_price',
  'price_basis',
  'sale_unit_type',
  'promo_mechanic',
  'inner_pack_count',
  'each_size_value',
  'each_size_unit',
  'total_content_value',
  'total_content_unit',
  'retailer_checkout_multibuy_qty',
  'factory_bonus_paid_qty',
  'factory_bonus_free_qty',
  'factory_bonus_extra_value',
  'factory_bonus_extra_unit',
  'is_indivisible_sale_unit',
  'is_uniform_size_across_variants',
  'unit_price_policy'
] as const

const PRICE_BASIS_SET = new Set<string>(WOR_SUPPORTED_ENUMS.price_basis)
const SALE_UNIT_SET = new Set<string>(WOR_SUPPORTED_ENUMS.sale_unit_type)
const PROMO_MECHANIC_SET = new Set<string>(WOR_SUPPORTED_ENUMS.promo_mechanic)
const MEASUREMENT_UNIT_SET = new Set<string>(WOR_SUPPORTED_ENUMS.measurement_unit)
const VALID_ACTIONS = new Set<WorAction>(['keep', 'correct', 'split', 'exclude', 'review', 'promotion_only'])

const PROMOTION_ONLY_REASON_RE = /^PROMOTION_ONLY:(DISCOUNT_WITHOUT_PRICE|UNDEFINED_BASKET)\s*\|\s*(.+)$/
const VALID_IDENTITY_TYPES = new Set(['packaged_product', 'generic_product', 'non_grocery_product'])
const VALID_PROD_QUALITIES = new Set(['supported', 'provisional'])
const VALID_SCOPES = new Set(['single', 'assortment', 'bundle', 'unknown'])
const VALID_COVERAGES = new Set(['complete', 'partial', 'unknown'])

/**
 * Stale extraction ambiguity/discrepancy flags that WOR `action: "keep"` can resolve
 * when backed by inspected visual evidence (`evidence` with `price` support).
 * Genuine active commercial contradictions (missing/inverted price, multi-price compound
 * offers, active EN/AR measure contradictions, invalid pack math, missing titles) are
 * ALWAYS re-checked independently by `revalidateOfferItem` and `validateOfferQuantityConsistency`.
 */
const WOR_KEEP_RESOLVABLE_CONFLICT_CODES = new Set([
  'TEXT_VS_IMAGE_CONFLICT',
  'PROMO_QTY_VS_MFG_PACK_CONFLICT',
  'UNLABELED_SWATCH_OR_BOTTLE_VARIANTS',
  'MULTIPLE_PRODUCT_VARIANTS_DETECTED',
  'INCOMPLETE_VISIBLE_ASSORTMENT',
  'WEIGHT_RANGE_UNPAIRED',
  'PRICE_ROLE_AMBIGUOUS'
])

function filterConflictsForWorKeepRevalidation(rawCodes: unknown): string[] {
  if (!Array.isArray(rawCodes)) return []
  return rawCodes
    .map((c) => String(c))
    .filter((c) => !WOR_KEEP_RESOLVABLE_CONFLICT_CODES.has(c))
}

function filterWarningsForWorResolution(rawWarnings: unknown, suppressUnitConflicts?: boolean): string[] {
  if (!Array.isArray(rawWarnings)) return []
  return rawWarnings
    .map((w) => String(w))
    .filter((w) => {
      if (WOR_KEEP_RESOLVABLE_CONFLICT_CODES.has(w)) return false
      if (
        suppressUnitConflicts &&
        /UNIT|QUANTITY|PACK|MULTI_VARIANT|WEIGHT_RANGE|INCOMPLETE_VISIBLE_ASSORTMENT/i.test(w)
      ) {
        return false
      }
      return true
    })
}

function parsePromotionOnlyDecision(
  dec: WorDecision,
  outputSchemaVersion: string
): {
  code: WorPromotionOnlyReasonCode
  explanation: string
  kind: 'percentage_only_promotion' | 'undefined_basket_promotion'
  isLegacyV10Tagged: boolean
} | null {
  const isExplicit11 = dec.action === 'promotion_only'
  const isLegacy10Tagged =
    dec.action === 'review' &&
    outputSchemaVersion === WOR_OUTPUT_SCHEMA_VERSION_1_0 &&
    dec.review_question === WOR_LEGACY_PROMOTION_ONLY_REVIEW_QUESTION &&
    typeof dec.reason === 'string' &&
    PROMOTION_ONLY_REASON_RE.test(dec.reason.trim())
  if (!isExplicit11 && !isLegacy10Tagged) return null
  const m = PROMOTION_ONLY_REASON_RE.exec(String(dec.reason || '').trim())
  if (!m) {
    return {
      code: 'DISCOUNT_WITHOUT_PRICE',
      explanation: '',
      kind: 'percentage_only_promotion',
      isLegacyV10Tagged: isLegacy10Tagged
    }
  }
  const code = m[1] as WorPromotionOnlyReasonCode
  return {
    code,
    explanation: m[2].trim(),
    kind: code === 'UNDEFINED_BASKET' ? 'undefined_basket_promotion' : 'percentage_only_promotion',
    isLegacyV10Tagged: isLegacy10Tagged
  }
}

function isLegacyPromotionOnlyTaggedDecision(dec: WorDecision, outputSchemaVersion: string): boolean {
  return (
    dec.action === 'review' &&
    outputSchemaVersion === WOR_OUTPUT_SCHEMA_VERSION_1_0 &&
    dec.review_question === WOR_LEGACY_PROMOTION_ONLY_REVIEW_QUESTION &&
    typeof dec.reason === 'string' &&
    PROMOTION_ONLY_REASON_RE.test(dec.reason.trim())
  )
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function isPosFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
}

function isPosIntOrNull(v: unknown): v is number | null {
  if (v === null) return true
  return typeof v === 'number' && Number.isInteger(v) && v >= 1
}

function checkExactKeys(obj: Record<string, any>, expected: readonly string[], label: string, errors: string[]): boolean {
  const actual = Object.keys(obj)
  const expSet = new Set(expected)
  const extra = actual.filter((k) => !expSet.has(k))
  const missing = expected.filter((k) => !(k in obj))
  if (extra.length > 0 || missing.length > 0) {
    errors.push(
      `${label}: Object keys mismatch${missing.length ? ` (missing: ${missing.join(', ')})` : ''}${extra.length ? ` (unexpected: ${extra.join(', ')})` : ''}.`
    )
    return false
  }
  return true
}

function getLeafTaxonomyMap(): Map<string, boolean> {
  const data = getApprovedTaxonomyData()
  const parents = new Set<string>()
  for (const c of data.categories) {
    if (c.parent_category_unique_id) parents.add(c.parent_category_unique_id)
  }
  const map = new Map<string, boolean>()
  for (const c of data.categories) {
    map.set(c.category_unique_id, !parents.has(c.category_unique_id))
  }
  return map
}

function validatePairedMeasurement(
  val: unknown,
  unit: unknown,
  fieldPrefix: string,
  errors: string[]
): void {
  const hasVal = val !== null && val !== undefined
  const hasUnit = unit !== null && unit !== undefined
  if (hasVal !== hasUnit) {
    errors.push(`${fieldPrefix}: value and unit must both be present or both null.`)
    return
  }
  if (hasVal) {
    if (!isPosFinite(val)) {
      errors.push(`${fieldPrefix}_value: must be a positive finite number.`)
    }
    if (!isNonEmptyString(unit) || !MEASUREMENT_UNIT_SET.has(unit)) {
      errors.push(`${fieldPrefix}_unit: unsupported measurement unit "${String(unit)}".`)
    }
  }
}

export class WorRecoveryImportService {
  private buildTempIdForRecoveryRef(recoveryId: string, ref: string): string {
    const hash = sha256Hex(`${recoveryId}:${ref}`).slice(0, 12)
    return `WOR_TEMP_${hash}`
  }

  public async previewRecoveryJson(params: {
    batchDir: string
    rawJsonText: string
    fileName?: string | null
    offers: UnifiedBatchOffer[]
    batchManifest?: BatchManifest | null
    catalogSnapshot?: WprCatalogSnapshotData | null
    pgClient?: SqlQueryable | null
    allowIsolatedTestDb?: boolean
  }): Promise<WorImportPreviewResult> {
    const validation = await this.validateRecoveryPayload(params)
    return {
      valid: validation.valid,
      outcome: validation.isIdempotentReplay
        ? 'idempotent_replay'
        : validation.valid
          ? 'ready_to_import'
          : 'rejected',
      recoveryId: validation.exportRecord?.recoveryId ?? validation.parsed?.recovery_id ?? null,
      errors: validation.errors,
      warnings: validation.warnings,
      counts: validation.counts,
      candidatePreviews: validation.candidatePreviews
    }
  }

  public async importRecoveryJson(params: {
    batchDir: string
    rawJsonText: string
    fileName?: string | null
    offers: UnifiedBatchOffer[]
    batchManifest?: BatchManifest | null
    catalogSnapshot?: WprCatalogSnapshotData | null
    pgClient?: SqlQueryable | null
    allowIsolatedTestDb?: boolean
  }): Promise<{
    outcome: 'accepted' | 'idempotent_replay' | 'rejected'
    recoveryId: string | null
    importOperationId: string
    errors: string[]
    warnings: string[]
    counts: WorImportRecord['counts']
    session: WorRecoverySessionState | null
    overlay: WorRecoveryOverlayState | null
  }> {
    const validation = await this.validateRecoveryPayload(params)
    const importOperationId = crypto.randomUUID()
    const nowIso = new Date().toISOString()
    const session = sharedWorBatchExportService.loadSession(params.batchDir)
    const resultSha = sha256Hex(Buffer.from(params.rawJsonText, 'utf8'))

    if (validation.isIdempotentReplay && session && validation.exportRecord) {
      return {
        outcome: 'idempotent_replay',
        recoveryId: validation.exportRecord.recoveryId,
        importOperationId,
        errors: [],
        warnings: ['IDEMPOTENT_REPLAY: Identical WOR recovery result already imported.'],
        counts: validation.counts,
        session,
        overlay: sharedWorBatchExportService.loadOverlay(params.batchDir)
      }
    }

    if (!validation.valid || !validation.parsed || !validation.exportRecord || !session) {
      if (session) {
        session.imports.push({
          importOperationId,
          recoveryId: validation.exportRecord?.recoveryId ?? validation.parsed?.recovery_id ?? 'unknown',
          fileName: params.fileName ?? null,
          inputArchiveSha256: validation.exportRecord?.inputArchiveSha256 ?? '',
          resultSha256: resultSha,
          outcome: 'rejected',
          errors: validation.errors,
          warnings: validation.warnings,
          counts: validation.counts,
          importedAt: nowIso
        })
        session.updatedAt = nowIso
        sharedWorBatchExportService.saveSessionAtomic(params.batchDir, session)
      }
      return {
        outcome: 'rejected',
        recoveryId: validation.exportRecord?.recoveryId ?? validation.parsed?.recovery_id ?? null,
        importOperationId,
        errors: validation.errors,
        warnings: validation.warnings,
        counts: validation.counts,
        session,
        overlay: sharedWorBatchExportService.loadOverlay(params.batchDir)
      }
    }

    const parsed = validation.parsed
    const exportRecord = validation.exportRecord
    const offersByKey = new Map(params.offers.map((o) => [o.batchOfferKey, o]))
    const existingOverlay = sharedWorBatchExportService.loadOverlay(params.batchDir)

    const newTempProducts: Record<string, TemporaryProductGroup> = {
      ...(existingOverlay?.temporaryProducts || {})
    }
    const newProposals: Record<string, MatchingProposal> = {
      ...(existingOverlay?.proposals || {})
    }
    const sourceDecisions: Record<string, WorSourceDecisionOverlay> = {
      ...(existingOverlay?.sourceDecisions || {})
    }
    const splitChildren: Record<string, WorAppliedOfferOverlay> = {
      ...(existingOverlay?.splitChildren || {})
    }

    // Clear previous splitChildren owned by any re-imported parent candidate
    for (const dec of parsed.decisions) {
      const prevDec = sourceDecisions[dec.id]
      if (prevDec?.splitChildKeys?.length) {
        for (const ck of prevDec.splitChildKeys) {
          delete splitChildren[ck]
          delete newProposals[ck]
        }
      }
    }

    const newProductByRef = new Map<string, WorNewProduct>()
    for (const np of parsed.new_products) {
      newProductByRef.set(np.ref, np)
    }

    const catalogSnapshotByRef = validation.catalogSnapshotByRef
    const tempIdByRecoveryRef = new Map<string, string>()

    const ensureTemporaryProductForNewRef = (ref: string, offerKeyForLink: string): string => {
      const np = newProductByRef.get(ref)!
      const tempId = tempIdByRecoveryRef.get(ref) || this.buildTempIdForRecoveryRef(exportRecord.recoveryId, ref)
      tempIdByRecoveryRef.set(ref, tempId)
      const existingGroup = newTempProducts[tempId]
      const leafCatUuid = taxonomyIdToDeterministicUuid(np.category)
      if (!existingGroup) {
        const brandText = np.brand_en || np.brand_ar || null
        const brandKey = np.unbranded
          ? 'unbranded'
          : normWprCompact(brandText) || 'unknown'
        newTempProducts[tempId] = {
          temporaryId: tempId,
          brandKey,
          brandNameAr: np.brand_ar,
          brandNameEn: np.brand_en,
          brandEn: np.brand_en,
          brandAr: np.brand_ar,
          brand: brandText,
          productNameAr: np.name_ar,
          productNameEn: np.name_en,
          variantOrFlavor: np.variant_en || np.variant_ar || null,
          modelNumber: np.model,
          eachSizeValue: np.size_value,
          eachSizeUnit: np.size_unit,
          innerPackCount: np.pack_count,
          saleUnitType: np.sale_unit_type || 'unknown',
          categoryId: leafCatUuid,
          approvedTaxonomyId: np.category,
          approvedCategoryId: leafCatUuid,
          domain: np.identity_type === 'non_grocery_product' ? 'other_non_grocery' : 'grocery',
          sourceOfferKeys: [offerKeyForLink],
          representativeCropPath: null,
          confidence: np.quality === 'supported' ? 'high' : 'medium',
          createdAt: nowIso,
          operatorDecision: 'proposed',
          wprResolutionBatchId: exportRecord.recoveryId,
          wprIdentityType: np.identity_type,
          wprIdentityQuality: np.quality,
          wprProductQuality: np.quality,
          wprCategory: np.category,
          wprModelNumber: np.model,
          wprPackageForm: np.package_form,
          wprAttributes: np.attributes || {},
          wprUnbranded: np.unbranded,
          wprCanonicalNewRef: ref,
          originalWprNewRef: ref
        } as any
      } else if (!existingGroup.sourceOfferKeys.includes(offerKeyForLink)) {
        existingGroup.sourceOfferKeys = [...existingGroup.sourceOfferKeys, offerKeyForLink]
      }
      return tempId
    }

    const buildOverlayProposal = (paramsProp: {
      offerKey: string
      sourceOfferId: string
      sourcePage: number
      leafletId: string
      supermarketName: string | null
      proposed: WorDecision['offers'][number]
    }): MatchingProposal => {
      const { offerKey, sourceOfferId, sourcePage, leafletId, supermarketName, proposed } = paramsProp
      const primaryMember = proposed.identity.members[0]
      const category = proposed.identity.category
      const leafCatUuid = taxonomyIdToDeterministicUuid(category)

      const memberLinks = proposed.identity.members.map((m) => {
        if (m.ref.startsWith('P:')) {
          const pid = m.ref.slice(2)
          return {
            targetKind: 'existing' as const,
            targetType: 'existing_product' as const,
            existingProductId: /^\d+$/.test(pid) ? Number(pid) : pid,
            quality: m.quality,
            sub: m.source_parts.join(','),
            approvedTaxonomyId: category,
            approvedCategoryId: leafCatUuid
          }
        }
        if (m.ref.startsWith('S:')) {
          const tempKey = m.ref.slice(2)
          return {
            targetKind: 'new' as const,
            targetType: 'new_product' as const,
            reconciledTemporaryKey: tempKey,
            quality: m.quality,
            sub: m.source_parts.join(','),
            approvedTaxonomyId: category,
            approvedCategoryId: leafCatUuid
          }
        }
        const worTempId = ensureTemporaryProductForNewRef(m.ref, offerKey)
        return {
          targetKind: 'new' as const,
          targetType: 'new_product' as const,
          reconciledTemporaryKey: worTempId,
          quality: m.quality,
          sub: m.source_parts.join(','),
          approvedTaxonomyId: category,
          approvedCategoryId: leafCatUuid
        }
      })

      const isSingle = proposed.identity.scope === 'single' && memberLinks.length === 1
      let decision: MatchingProposal['decision'] = 'temporary'
      let matchedProductId: string | null = null
      let matchedProduct: any
      let temporaryId: string | null = null

      if (primaryMember.ref.startsWith('P:')) {
        decision = 'existing'
        matchedProductId = primaryMember.ref.slice(2)
        const snapEntry = catalogSnapshotByRef.get(primaryMember.ref)
        if (snapEntry) {
          matchedProduct = {
            id: matchedProductId,
            nameEn: snapEntry.product.name_en,
            nameAr: snapEntry.product.name_ar,
            brand: snapEntry.product.brand_en,
            sizeValue: snapEntry.product.size_value,
            sizeUnit: snapEntry.product.size_unit
          }
        }
      } else if (primaryMember.ref.startsWith('S:')) {
        decision = 'temporary'
        temporaryId = primaryMember.ref.slice(2)
      } else {
        decision = 'temporary'
        temporaryId = ensureTemporaryProductForNewRef(primaryMember.ref, offerKey)
      }

      const proposal: MatchingProposal = {
        batchOfferKey: offerKey,
        sourceOfferId,
        sourcePage,
        leafletId,
        supermarketName,
        decision,
        matchedProductId,
        matchedProduct,
        matchedDatabaseContext: params.pgClient ? session.databaseContext : undefined,
        temporaryId,
        confidence: primaryMember.quality === 'supported' ? 'high' : 'medium',
        matchMethod: 'deterministic',
        operatorDecision: 'proposed',
        operatorNotes: `Wifran Offer Recovery v1.0 (${proposed.identity.scope}/${proposed.identity.coverage})`,
        validationIssues: [],
        updatedAt: nowIso
      }
      ;(proposal as any).approvedTaxonomyId = category
      ;(proposal as any).approvedCategoryId = leafCatUuid
      ;(proposal as any).wprResolution = {
        resBatchId: exportRecord.recoveryId,
        status: 'mapped',
        scope: proposed.identity.scope,
        coverage: proposed.identity.coverage === 'unknown' ? 'partial' : proposed.identity.coverage,
        associationQuality: primaryMember.quality,
        // Recovery results NEVER authorize confirmed exact comparisons directly
        exactComparisonAllowed: false,
        exactIdentityCandidate: false,
        requiresExceptionalReview: false,
        approvedTaxonomyId: category,
        approvedCategoryId: leafCatUuid,
        memberLinks: memberLinks.map((ml) => ({
          ...ml,
          exactIdentityCandidate: false
        })),
        singleMember: isSingle
      }
      return proposal
    }

    for (const dec of parsed.decisions) {
      const parentOffer = offersByKey.get(dec.id)
      if (!parentOffer) continue

      if (dec.action === 'keep') {
        const proposed = dec.offers[0] ?? null
        let appliedOffer: WorAppliedOfferOverlay | null = null
        if (proposed) {
          newProposals[dec.id] = buildOverlayProposal({
            offerKey: dec.id,
            sourceOfferId: parentOffer.sourceOfferId,
            sourcePage: parentOffer.sourcePage,
            leafletId: parentOffer.leafletId,
            supermarketName: parentOffer.supermarketName ?? null,
            proposed
          })
          appliedOffer = {
            batchOfferKey: dec.id,
            parentBatchOfferKey: null,
            parentSourceOfferId: null,
            sourceOfferId: parentOffer.sourceOfferId,
            sourceOfferAnchor:
              String((parentOffer.canonical as any)?.source?.source_anchor || '') ||
              generateDurableItemAnchor({
                titleEn: proposed.commercial.title_en,
                titleAr: proposed.commercial.title_ar,
                eachSizeValue: proposed.commercial.each_size_value,
                eachSizeUnit: proposed.commercial.each_size_unit,
                innerPackCount: proposed.commercial.inner_pack_count,
                fallbackRawId: parentOffer.sourceOfferId
              }),
            sourceParts: proposed.source_parts,
            action: 'keep',
            commercial: proposed.commercial,
            identity: proposed.identity
          }
        }
        sourceDecisions[dec.id] = {
          candidateId: dec.id,
          sourceOfferId: parentOffer.sourceOfferId,
          revisionSha256: dec.revision_sha256,
          action: 'keep',
          reason: dec.reason,
          reviewQuestion: null,
          evidence: dec.evidence,
          supersededBySplit: false,
          splitChildKeys: [],
          excluded: false,
          deferredByOperator: false,
          appliedOffer,
          resolvedAt: nowIso,
          resolvedBy: 'wor_v1'
        }
      } else if (dec.action === 'exclude') {
        sourceDecisions[dec.id] = {
          candidateId: dec.id,
          sourceOfferId: parentOffer.sourceOfferId,
          revisionSha256: dec.revision_sha256,
          action: 'exclude',
          reason: dec.reason,
          reviewQuestion: null,
          evidence: dec.evidence,
          supersededBySplit: false,
          splitChildKeys: [],
          excluded: true,
          deferredByOperator: false,
          appliedOffer: null,
          resolvedAt: nowIso,
          resolvedBy: 'wor_v1'
        }
      } else if (dec.action === 'promotion_only' || (dec.action === 'review' && isLegacyPromotionOnlyTaggedDecision(dec, parsed.schema_version))) {
        const promoInfo = parsePromotionOnlyDecision(dec, parsed.schema_version)!
        sourceDecisions[dec.id] = {
          candidateId: dec.id,
          sourceOfferId: parentOffer.sourceOfferId,
          revisionSha256: dec.revision_sha256,
          action: 'promotion_only',
          reason: dec.reason,
          reviewQuestion: null,
          evidence: dec.evidence,
          supersededBySplit: false,
          splitChildKeys: [],
          excluded: false,
          deferredByOperator: false,
          promotionOnly: true,
          promotionOnlyKind: promoInfo.kind,
          promotionOnlyCode: promoInfo.code,
          promotionOnlyReason: promoInfo.explanation,
          appliedOffer: null,
          resolvedAt: nowIso,
          resolvedBy: 'wor_v1'
        }
      } else if (dec.action === 'review') {
        sourceDecisions[dec.id] = {
          candidateId: dec.id,
          sourceOfferId: parentOffer.sourceOfferId,
          revisionSha256: dec.revision_sha256,
          action: 'review',
          reason: dec.reason,
          reviewQuestion: dec.review_question,
          evidence: dec.evidence,
          supersededBySplit: false,
          splitChildKeys: [],
          excluded: false,
          deferredByOperator: false,
          appliedOffer: null,
          resolvedAt: nowIso,
          resolvedBy: 'wor_v1'
        }
      } else if (dec.action === 'correct') {
        const proposed = dec.offers[0]
        const prop = buildOverlayProposal({
          offerKey: dec.id,
          sourceOfferId: parentOffer.sourceOfferId,
          sourcePage: parentOffer.sourcePage,
          leafletId: parentOffer.leafletId,
          supermarketName: parentOffer.supermarketName ?? null,
          proposed
        })
        newProposals[dec.id] = prop
        const appliedOffer: WorAppliedOfferOverlay = {
          batchOfferKey: dec.id,
          parentBatchOfferKey: null,
          parentSourceOfferId: null,
          sourceOfferId: parentOffer.sourceOfferId,
          sourceOfferAnchor:
            String((parentOffer.canonical as any)?.source?.source_anchor || '') ||
            generateDurableItemAnchor({
              titleEn: proposed.commercial.title_en,
              titleAr: proposed.commercial.title_ar,
              eachSizeValue: proposed.commercial.each_size_value,
              eachSizeUnit: proposed.commercial.each_size_unit,
              innerPackCount: proposed.commercial.inner_pack_count,
              fallbackRawId: parentOffer.sourceOfferId
            }),
          sourceParts: proposed.source_parts,
          action: 'correct',
          commercial: proposed.commercial,
          identity: proposed.identity
        }
        sourceDecisions[dec.id] = {
          candidateId: dec.id,
          sourceOfferId: parentOffer.sourceOfferId,
          revisionSha256: dec.revision_sha256,
          action: 'correct',
          reason: dec.reason,
          reviewQuestion: null,
          evidence: dec.evidence,
          supersededBySplit: false,
          splitChildKeys: [],
          excluded: false,
          deferredByOperator: false,
          appliedOffer,
          resolvedAt: nowIso,
          resolvedBy: 'wor_v1'
        }
      } else if (dec.action === 'split') {
        const childKeys: string[] = []
        dec.offers.forEach((proposed, idx) => {
          const partHash = sha256Hex(proposed.source_parts.join('|')).slice(0, 6)
          const childSourceId = `${parentOffer.sourceOfferId}::wor_${idx + 1}_${partHash}`
          const childKey = `${parentOffer.batchId}:${parentOffer.leafletId}:${parentOffer.sourcePage}:${childSourceId}`
          childKeys.push(childKey)
          const prop = buildOverlayProposal({
            offerKey: childKey,
            sourceOfferId: childSourceId,
            sourcePage: parentOffer.sourcePage,
            leafletId: parentOffer.leafletId,
            supermarketName: parentOffer.supermarketName ?? null,
            proposed
          })
          newProposals[childKey] = prop
          splitChildren[childKey] = {
            batchOfferKey: childKey,
            parentBatchOfferKey: dec.id,
            parentSourceOfferId: parentOffer.sourceOfferId,
            sourceOfferId: childSourceId,
            sourceOfferAnchor: generateDurableItemAnchor({
              titleEn: proposed.commercial.title_en,
              titleAr: proposed.commercial.title_ar,
              eachSizeValue: proposed.commercial.each_size_value,
              eachSizeUnit: proposed.commercial.each_size_unit,
              innerPackCount: proposed.commercial.inner_pack_count,
              bboxNorm: (parentOffer as any).sourceBboxNorm ?? null,
              fallbackRawId: childSourceId
            }),
            sourceParts: proposed.source_parts,
            action: 'split',
            commercial: proposed.commercial,
            identity: proposed.identity
          }
        })
        sourceDecisions[dec.id] = {
          candidateId: dec.id,
          sourceOfferId: parentOffer.sourceOfferId,
          revisionSha256: dec.revision_sha256,
          action: 'split',
          reason: dec.reason,
          reviewQuestion: null,
          evidence: dec.evidence,
          supersededBySplit: true,
          splitChildKeys: childKeys,
          excluded: false,
          deferredByOperator: false,
          appliedOffer: null,
          resolvedAt: nowIso,
          resolvedBy: 'wor_v1'
        }
      }
    }

    const nextOverlay: WorRecoveryOverlayState = {
      schemaVersion: 'wifran.offer_recovery.overlay/1.0',
      batchId: session.batchId,
      activeRecoveryId: exportRecord.recoveryId,
      resultSha256: resultSha,
      updatedAt: nowIso,
      sourceDecisions,
      splitChildren,
      temporaryProducts: newTempProducts,
      proposals: newProposals
    }
    sharedWorBatchExportService.saveOverlayAtomic(params.batchDir, nextOverlay)

    const importRecord: WorImportRecord = {
      importOperationId,
      recoveryId: exportRecord.recoveryId,
      fileName: params.fileName ?? null,
      inputArchiveSha256: exportRecord.inputArchiveSha256,
      resultSha256: resultSha,
      schemaVersion: parsed.schema_version,
      outcome: 'accepted',
      errors: [],
      warnings: validation.warnings,
      counts: validation.counts,
      importedAt: nowIso
    }

    exportRecord.status = 'imported'
    session.activeRecoveryId = exportRecord.recoveryId
    session.imports.push(importRecord)
    session.updatedAt = nowIso
    sharedWorBatchExportService.saveSessionAtomic(params.batchDir, session)

    return {
      outcome: 'accepted',
      recoveryId: exportRecord.recoveryId,
      importOperationId,
      errors: [],
      warnings: validation.warnings,
      counts: validation.counts,
      session,
      overlay: nextOverlay
    }
  }

  private async validateRecoveryPayload(params: {
    batchDir: string
    rawJsonText: string
    offers: UnifiedBatchOffer[]
    batchManifest?: BatchManifest | null
    catalogSnapshot?: WprCatalogSnapshotData | null
    pgClient?: SqlQueryable | null
    allowIsolatedTestDb?: boolean
  }) {
    const errors: string[] = []
    const warnings: string[] = []
    const emptyCounts: WorImportRecord['counts'] = {
      decisionsTotal: 0,
      keepCount: 0,
      correctCount: 0,
      splitParentsCount: 0,
      splitChildrenCreatedCount: 0,
      excludeCount: 0,
      promotionOnlyCount: 0,
      reviewCount: 0,
      newProductsAcceptedCount: 0,
      reusedCatalogRefsCount: 0
    }
    const candidatePreviews: WorImportPreviewResult['candidatePreviews'] = []

    const session = sharedWorBatchExportService.loadSession(params.batchDir)
    if (!session) {
      return {
        valid: false,
        isIdempotentReplay: false,
        parsed: null as WorOutputPayload | null,
        exportRecord: null,
        catalogSnapshotByRef: new Map<string, { ref: string; product: Record<string, any> }>(),
        errors: ['WOR_SESSION_NOT_FOUND: No WOR export session exists for this batch.'],
        warnings,
        counts: emptyCounts,
        candidatePreviews
      }
    }

    let parsed: any
    try {
      parsed = parseStrictJsonNoDuplicateKeys<any>(params.rawJsonText)
    } catch (err: any) {
      return {
        valid: false,
        isIdempotentReplay: false,
        parsed: null,
        exportRecord: null,
        catalogSnapshotByRef: new Map(),
        errors: [`INVALID_JSON: ${err?.message || String(err)}`],
        warnings,
        counts: emptyCounts,
        candidatePreviews
      }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        valid: false,
        isIdempotentReplay: false,
        parsed: null,
        exportRecord: null,
        catalogSnapshotByRef: new Map(),
        errors: ['INVALID_ROOT_TYPE: Recovery output must be a JSON object.'],
        warnings,
        counts: emptyCounts,
        candidatePreviews
      }
    }

    checkExactKeys(parsed, REQUIRED_TOP_KEYS, 'root', errors)
    const isOutputV11 = parsed.schema_version === WOR_OUTPUT_SCHEMA_VERSION
    const isOutputV10 = parsed.schema_version === WOR_OUTPUT_SCHEMA_VERSION_1_0
    if (!isOutputV11 && !isOutputV10) {
      errors.push(
        `UNSUPPORTED_SCHEMA_VERSION: Expected "${WOR_OUTPUT_SCHEMA_VERSION}" or "${WOR_OUTPUT_SCHEMA_VERSION_1_0}", got "${String(parsed.schema_version)}".`
      )
    }
    if (parsed.job_status !== 'complete') {
      errors.push(
        `INCOMPLETE_JOB_STATUS: Expected job_status="complete", got "${String(parsed.job_status)}". Checkpoints are rejected on import.`
      )
    }
    if (parsed.batch_id !== session.batchId) {
      errors.push(`BATCH_ID_MISMATCH: Expected "${session.batchId}", got "${String(parsed.batch_id)}".`)
    }

    const exportRecord =
      session.exports.find((ex) => ex.recoveryId === parsed.recovery_id && ex.status !== 'superseded') ?? null
    const supersededExport =
      !exportRecord ? session.exports.find((ex) => ex.recoveryId === parsed.recovery_id && ex.status === 'superseded') : null

    if (!exportRecord) {
      errors.push(
        supersededExport
          ? `STALE_RECOVERY_EXPORT: Recovery job "${String(parsed.recovery_id)}" was superseded.`
          : `UNKNOWN_RECOVERY_ID: Recovery job "${String(parsed.recovery_id)}" was not exported by this batch.`
      )
      return {
        valid: false,
        isIdempotentReplay: false,
        parsed: null,
        exportRecord: null,
        catalogSnapshotByRef: new Map(),
        errors,
        warnings,
        counts: emptyCounts,
        candidatePreviews
      }
    }

    if (isOutputV11 || isOutputV10) {
      const expectedProtocol =
        exportRecord.protocolVersion ||
        exportRecord.snapshot?.protocol_version ||
        (exportRecord.inputSchemaVersion === WOR_INPUT_SCHEMA_VERSION
          ? '1.1'
          : exportRecord.inputSchemaVersion === WOR_INPUT_SCHEMA_VERSION_1_0
            ? '1.0'
            : '1.0')
      const expectedOutputSchema =
        expectedProtocol === '1.1' ? WOR_OUTPUT_SCHEMA_VERSION : WOR_OUTPUT_SCHEMA_VERSION_1_0
      if (parsed.schema_version !== expectedOutputSchema) {
        errors.push(
          `SCHEMA_VERSION_MISMATCH: Recovery export "${exportRecord.recoveryId}" used protocol ${expectedProtocol} (requires "${expectedOutputSchema}"), got "${String(parsed.schema_version)}".`
        )
      }
    }

    const resultSha = sha256Hex(Buffer.from(params.rawJsonText, 'utf8'))
    const alreadyAccepted = session.imports.some(
      (im) =>
        im.outcome === 'accepted' &&
        im.recoveryId === exportRecord.recoveryId &&
        im.resultSha256 === resultSha
    )
    if (alreadyAccepted) {
      const prev = session.imports.find(
        (im) => im.outcome === 'accepted' && im.recoveryId === exportRecord.recoveryId && im.resultSha256 === resultSha
      )!
      return {
        valid: true,
        isIdempotentReplay: true,
        parsed: parsed as WorOutputPayload,
        exportRecord,
        catalogSnapshotByRef: new Map(),
        errors: [],
        warnings: [],
        counts: prev.counts,
        candidatePreviews
      }
    }

    if (parsed.input_archive_sha256 !== exportRecord.inputArchiveSha256) {
      errors.push(
        `INPUT_ARCHIVE_SHA256_MISMATCH: Archive SHA-256 "${String(parsed.input_archive_sha256)}" does not match exported ZIP "${exportRecord.inputArchiveSha256}".`
      )
    }

    // Snapshot & runtime epoch verification (stale snapshot rejection)
    const snap = parsed.snapshot
    if (!snap || typeof snap !== 'object') {
      errors.push('MISSING_SNAPSHOT: snapshot object is required.')
    } else {
      if (snap.extraction_session_id !== exportRecord.snapshot.extraction_session_id) {
        errors.push(`STALE_SNAPSHOT_SESSION: extraction_session_id mismatch.`)
      }
      if (snap.catalog_epoch_id !== exportRecord.snapshot.catalog_epoch_id) {
        errors.push(`STALE_SNAPSHOT_EPOCH: catalog_epoch_id mismatch.`)
      }
      if (snap.reset_generation !== exportRecord.snapshot.reset_generation) {
        errors.push(`STALE_SNAPSHOT_GENERATION: reset_generation mismatch.`)
      }
      if (snap.state_sha256 !== exportRecord.snapshot.state_sha256) {
        errors.push(`STALE_SNAPSHOT_STATE_SHA256: state_sha256 does not match exported recovery snapshot.`)
      }
      if (exportRecord.wprSessionDigest && snap.wpr_session_digest && snap.wpr_session_digest !== exportRecord.wprSessionDigest) {
        errors.push(`STALE_SNAPSHOT_WPR_DIGEST: snapshot.wpr_session_digest does not match exported recovery snapshot.`)
      }
    }

    try {
      const liveRuntime = await loadSystemRuntimeState(params.pgClient, {
        allowPre024LegacyFallback: Boolean(params.allowIsolatedTestDb)
      })
      if (
        liveRuntime.catalogEpochId !== exportRecord.snapshot.catalog_epoch_id ||
        liveRuntime.resetGeneration !== exportRecord.snapshot.reset_generation
      ) {
        errors.push(
          `LIVE_EPOCH_MISMATCH: Exported snapshot epoch (${exportRecord.snapshot.reset_generation}/${exportRecord.snapshot.catalog_epoch_id}) is stale vs live runtime (${liveRuntime.resetGeneration}/${liveRuntime.catalogEpochId}).`
        )
      }
    } catch (epochErr: any) {
      errors.push(epochErr?.message || String(epochErr))
    }

    // Upstream workflow completion & WPR session digest check
    const wprSession = sharedWprBatchExportService.loadSession(params.batchDir)
    const matchingManifestPath = path.join(params.batchDir, 'matching', 'manifest.json')
    const matchingManifest: MatchingRunManifest | null = fs.existsSync(matchingManifestPath)
      ? JSON.parse(fs.readFileSync(matchingManifestPath, 'utf8'))
      : null
    const diskBatchManifestPath = path.join(params.batchDir, 'batch-manifest.json')
    const effectiveBatchManifest: BatchManifest | null =
      params.batchManifest ??
      (fs.existsSync(diskBatchManifestPath) ? JSON.parse(fs.readFileSync(diskBatchManifestPath, 'utf8')) : null)
    const wfState = computeBatchWorkflowState({
      batchManifest: effectiveBatchManifest,
      wprSession,
      worSession: session,
      matchingManifest,
      currentOffers: params.offers
    })
    if (effectiveBatchManifest && !wfState.extraction.isComplete) {
      errors.push(
        `EXTRACTION_INCOMPLETE: WOR import requires every selected page to finish cleanly (${wfState.extraction.blockingReasons.join(', ')}).`
      )
    }
    if (!wfState.wpr.isComplete) {
      errors.push(
        `WPR_INCOMPLETE: WOR import requires complete WPR resolution and reconciliation (${wfState.wpr.blockingReasons.join(', ')}).`
      )
    }
    const liveWprDigest = computeWprSessionDigest({ wprSession, matchingManifest })
    if (exportRecord.wprSessionDigest && liveWprDigest && exportRecord.wprSessionDigest !== liveWprDigest) {
      errors.push(
        `STALE_WOR_EXPORT_WPR_CHANGED: WPR resolution state changed after WOR export "${exportRecord.recoveryId}". Re-export the WOR Input ZIP before importing.`
      )
    }

    // Live source-state drift protection: verify current offers/leaflet metadata haven't changed since export
    const liveOffersByKey = new Map(params.offers.map((o) => [o.batchOfferKey, o]))
    if (!exportRecord.zipPath || !fs.existsSync(exportRecord.zipPath)) {
      errors.push(
        `MISSING_EXPORT_ARCHIVE: Exported WOR archive "${exportRecord.zipPath || exportRecord.zipFileName}" is missing on disk; live source state cannot be verified.`
      )
    } else {
      try {
        const zipEntries = readZipBuffer(fs.readFileSync(exportRecord.zipPath))
        const exportedCandsRaw = zipEntries.get('candidates.json')
        if (exportedCandsRaw) {
          const exportedCands = JSON.parse(exportedCandsRaw.toString('utf8')) as Array<{
            id: string
            current_offer?: Record<string, any>
            context?: Record<string, any>
          }>
          for (const expCand of exportedCands) {
            const liveOff = liveOffersByKey.get(expCand.id)
            if (!liveOff) {
              errors.push(`STALE_SOURCE_STATE: Candidate "${expCand.id}" no longer exists in current batch offers.`)
              break
            }
            const curSnap = expCand.current_offer || {}
            const ctxSnap = expCand.context || {}
            const norm = (v: unknown) => (v === undefined ? null : v)
            if (
              norm(liveOff.promoPrice) !== norm(curSnap.promoPrice) ||
              norm(liveOff.originalPrice) !== norm(curSnap.originalPrice) ||
              norm(liveOff.titleEn) !== norm(curSnap.titleEn) ||
              norm(liveOff.titleAr) !== norm(curSnap.titleAr) ||
              norm(liveOff.each_size_value) !== norm(curSnap.each_size_value) ||
              norm(liveOff.each_size_unit) !== norm(curSnap.each_size_unit) ||
              norm(liveOff.inner_pack_count) !== norm(curSnap.inner_pack_count) ||
              norm(liveOff.sale_unit_type) !== norm(curSnap.sale_unit_type) ||
              norm(liveOff.price_basis) !== norm(curSnap.price_basis) ||
              norm(liveOff.supermarketId) !== norm(ctxSnap.supermarket_id) ||
              norm(liveOff.offerStartDate) !== norm(ctxSnap.offer_start_date) ||
              norm(liveOff.offerEndDate) !== norm(ctxSnap.offer_end_date) ||
              norm(liveOff.locationScope) !== norm(ctxSnap.location_scope) ||
              norm(liveOff.cityId) !== norm(ctxSnap.city_id) ||
              norm(liveOff.regionId) !== norm(ctxSnap.region_id)
            ) {
              errors.push(
                `STALE_SOURCE_STATE: Source offer or leaflet metadata for "${expCand.id}" changed after WOR export. Re-export the WOR ZIP before importing.`
              )
              break
            }
          }
        }
      } catch (driftErr: any) {
        errors.push(`STALE_SOURCE_STATE: Unable to verify exported archive against current source state (${driftErr?.message || driftErr}).`)
      }
    }

    if (!Array.isArray(parsed.new_products)) {
      errors.push('INVALID_NEW_PRODUCTS: new_products must be an array.')
    }
    if (!Array.isArray(parsed.decisions)) {
      errors.push('INVALID_DECISIONS: decisions must be an array.')
    }
    if (errors.length > 0) {
      return {
        valid: false,
        isIdempotentReplay: false,
        parsed: null,
        exportRecord,
        catalogSnapshotByRef: new Map(),
        errors,
        warnings,
        counts: emptyCounts,
        candidatePreviews
      }
    }

    // Build leaf taxonomy map & exported catalog reference map
    const leafTaxMap = getLeafTaxonomyMap()
    const exportedRefsSet = new Set(exportRecord.exportedCatalogRefs)
    const catalogSnapshotByRef = new Map<string, { ref: string; product: Record<string, any> }>()
    if (params.catalogSnapshot) {
      for (const p of params.catalogSnapshot.products) {
        const ref = `P:${p.id}`
        if (exportedRefsSet.has(ref)) {
          catalogSnapshotByRef.set(ref, { ref, product: p })
        }
      }
    }

    // Validate new_products definitions
    const newProdMap = new Map<string, WorNewProduct>()
    for (let i = 0; i < parsed.new_products.length; i++) {
      const np = parsed.new_products[i] as WorNewProduct
      if (!np || typeof np !== 'object') {
        errors.push(`new_products[${i}]: Must be an object.`)
        continue
      }
      if (!isNonEmptyString(np.ref) || !/^R:[A-Za-z0-9._-]+$/.test(np.ref)) {
        errors.push(`new_products[${i}]: ref must start with "R:" (received "${String(np.ref)}").`)
        continue
      }
      if (newProdMap.has(np.ref)) {
        errors.push(`DUPLICATE_NEW_PRODUCT_REF: Duplicate ref "${np.ref}".`)
        continue
      }
      if (!isNonEmptyString(np.name_en) || !isNonEmptyString(np.name_ar)) {
        errors.push(`${np.ref}: Both name_en and name_ar must be non-empty strings.`)
      }
      if (!VALID_IDENTITY_TYPES.has(np.identity_type)) {
        errors.push(`${np.ref}: Invalid identity_type "${String(np.identity_type)}".`)
      }
      if (!VALID_PROD_QUALITIES.has(np.quality)) {
        errors.push(`${np.ref}: Invalid quality "${String(np.quality)}".`)
      }
      const isLeafCat = leafTaxMap.get(np.category)
      if (isLeafCat === undefined) {
        errors.push(`${np.ref}: Unknown category "${String(np.category)}" not in Approved Taxonomy v1.0.`)
      } else if (!isLeafCat) {
        errors.push(`${np.ref}: Category "${np.category}" is a parent category; only leaf taxonomy IDs are permitted.`)
      } else {
        const expectedCat = getExpectedPrecedenceTaxonomyId({ nameEn: np.name_en, nameAr: np.name_ar })
        if (expectedCat && np.category !== expectedCat) {
          errors.push(`${np.ref}: Named-product taxonomy precedence requires "${expectedCat}", got "${np.category}".`)
        }
      }
      if (typeof np.unbranded !== 'boolean') {
        errors.push(`${np.ref}: unbranded must be boolean.`)
      } else if (np.unbranded && (isNonEmptyString(np.brand_en) || isNonEmptyString(np.brand_ar))) {
        errors.push(`${np.ref}: unbranded=true contradicts named brand.`)
      }
      validatePairedMeasurement(np.size_value, np.size_unit, `${np.ref}.size`, errors)
      if (!isPosIntOrNull(np.pack_count)) {
        errors.push(`${np.ref}: pack_count must be positive integer or null.`)
      }
      if (np.sale_unit_type !== null && np.sale_unit_type !== undefined && !SALE_UNIT_SET.has(String(np.sale_unit_type))) {
        errors.push(`${np.ref}: Invalid sale_unit_type "${String(np.sale_unit_type)}".`)
      }
      if (!np.attributes || typeof np.attributes !== 'object' || Array.isArray(np.attributes)) {
        errors.push(`${np.ref}: attributes must be a plain object.`)
      }
      newProdMap.set(np.ref, np)
    }

    // Verify 1:1 complete candidate coverage (no missing, duplicate, or unknown IDs)
    const expectedIds = new Set(exportRecord.candidateIds)
    const seenDecisionIds = new Set<string>()
    const usedNewProductRefs = new Set<string>()
    const reusedRefsSet = new Set<string>()
    const offersByKey = new Map(params.offers.map((o) => [o.batchOfferKey, o]))

    let keepCount = 0
    let correctCount = 0
    let splitParentsCount = 0
    let splitChildrenCreatedCount = 0
    let excludeCount = 0
    let promotionOnlyCount = 0
    let reviewCount = 0

    for (let i = 0; i < parsed.decisions.length; i++) {
      const dec = parsed.decisions[i] as WorDecision
      if (!dec || typeof dec !== 'object') {
        errors.push(`decisions[${i}]: Must be an object.`)
        continue
      }
      if (!checkExactKeys(dec as any, REQUIRED_DECISION_KEYS, `decisions[${i}]`, errors)) {
        continue
      }
      if (!isNonEmptyString(dec.id) || !expectedIds.has(dec.id)) {
        errors.push(`UNKNOWN_CANDIDATE_ID: Decision "${String(dec.id)}" was not in the exported recovery package.`)
        continue
      }
      if (seenDecisionIds.has(dec.id)) {
        errors.push(`DUPLICATE_DECISION_ID: Duplicate decision for "${dec.id}".`)
        continue
      }
      seenDecisionIds.add(dec.id)

      const expectedRev = exportRecord.candidateRevisionsById[dec.id]
      if (dec.revision_sha256 !== expectedRev) {
        errors.push(`REVISION_MISMATCH: Candidate "${dec.id}" revision_sha256 mismatch (stale or modified).`)
      }
      if (!VALID_ACTIONS.has(dec.action)) {
        errors.push(`${dec.id}: Unsupported action "${String(dec.action)}".`)
        continue
      }
      if (!isNonEmptyString(dec.reason)) {
        errors.push(`${dec.id}: reason must be a non-empty string.`)
      }

      // Evidence verification
      const allowedImagePaths = new Set(exportRecord.candidateImagePathsById[dec.id] || [])
      if (!Array.isArray(dec.evidence)) {
        errors.push(`${dec.id}: evidence must be an array.`)
        continue
      }
      const supportedSet = new Set<string>()
      for (let eIdx = 0; eIdx < dec.evidence.length; eIdx++) {
        const ev = dec.evidence[eIdx]
        if (!ev || typeof ev !== 'object' || !isNonEmptyString(ev.path) || !isNonEmptyString(ev.observation)) {
          errors.push(`${dec.id}.evidence[${eIdx}]: Invalid evidence entry.`)
          continue
        }
        if (!allowedImagePaths.has(ev.path)) {
          errors.push(`${dec.id}.evidence[${eIdx}]: Path "${ev.path}" does not belong to candidate images.`)
        }
        if (Array.isArray(ev.supports)) {
          for (const s of ev.supports) supportedSet.add(s)
        }
      }

      if (dec.action === 'promotion_only' && !isOutputV11) {
        errors.push(
          `${dec.id}: WOR_V1_0_UNSUPPORTED_ACTION: action="promotion_only" requires schema_version "${WOR_OUTPUT_SCHEMA_VERSION}".`
        )
        continue
      }

      const promoInfo = parsePromotionOnlyDecision(dec, parsed.schema_version)
      if (promoInfo) {
        if (dec.action === 'promotion_only' && dec.review_question !== null) {
          errors.push(`${dec.id}: promotion_only action requires review_question=null.`)
        }
        if (!Array.isArray(dec.offers) || dec.offers.length !== 0) {
          errors.push(`${dec.id}: promotion_only action requires offers=[].`)
        }
        if (!PROMOTION_ONLY_REASON_RE.test(String(dec.reason || '').trim()) || !promoInfo.explanation) {
          errors.push(
            `${dec.id}: PROMOTION_ONLY_INVALID_REASON: reason must match "PROMOTION_ONLY:(DISCOUNT_WITHOUT_PRICE|UNDEFINED_BASKET) | <explanation>".`
          )
        }
        if (dec.evidence.length === 0) {
          errors.push(`${dec.id}: promotion_only requires at least one inspected visual evidence entry.`)
        }
        const hasAllowedCrop = [...allowedImagePaths].some((p) => !/(?:^|\/)pages?\//i.test(p))
        const hasAllowedPage = [...allowedImagePaths].some((p) => /(?:^|\/)pages?\//i.test(p))
        const citedPaths = dec.evidence.map((ev) => String(ev?.path || ''))
        if (hasAllowedCrop && !citedPaths.some((p) => !/(?:^|\/)pages?\//i.test(p))) {
          errors.push(`${dec.id}: promotion_only requires evidence citing the assigned full-offer crop.`)
        }
        if (hasAllowedPage && !citedPaths.some((p) => /(?:^|\/)pages?\//i.test(p))) {
          errors.push(`${dec.id}: promotion_only requires evidence citing the assigned source page image.`)
        }
        if (!supportedSet.has('disposition') || (!supportedSet.has('price') && !supportedSet.has('price_basis'))) {
          errors.push(
            `${dec.id}: promotion_only requires visual evidence supporting both "price" (or "price_basis") and "disposition".`
          )
        }

        const origOffer = offersByKey.get(dec.id)
        if (origOffer) {
          const subItems = Array.isArray((origOffer.canonical as any)?.reconciled_v3?.sub_items)
            ? ((origOffer.canonical as any).reconciled_v3.sub_items as any[])
            : []
          const hasRecoverableSubPrices = subItems.some(
            (si: any) =>
              typeof si?.independent_promo_price === 'number' &&
              Number.isFinite(si.independent_promo_price) &&
              si.independent_promo_price > 0
          )
          if (hasRecoverableSubPrices) {
            errors.push(
              `${dec.id}: PROMOTION_ONLY_CONTRADICTION: Source evidence contains recoverable independent sub-item prices; split/correct instead.`
            )
          }
          if (
            promoInfo.code === 'DISCOUNT_WITHOUT_PRICE' &&
            typeof origOffer.promoPrice === 'number' &&
            Number.isFinite(origOffer.promoPrice) &&
            origOffer.promoPrice > 0
          ) {
            errors.push(
              `${dec.id}: PROMOTION_ONLY_CONTRADICTION: Offer already has a positive advertised promoPrice (${origOffer.promoPrice}); DISCOUNT_WITHOUT_PRICE applies only when no usable price is advertised.`
            )
          }
          if (promoInfo.code === 'UNDEFINED_BASKET') {
            const titleText = `${origOffer.titleEn || ''} ${origOffer.titleAr || ''}`
            const hasBasketWording = /\b(?:basket|ramadan\s*box|grocery\s*box|carton\s*box)\b|سلة|مقاضي/i.test(
              titleText
            )
            const proposalWpr = (matchingManifest?.proposals?.[dec.id] as any)?.wprResolution
            const hasConcreteSingleProduct =
              proposalWpr?.scope === 'single' &&
              proposalWpr?.coverage === 'complete' &&
              (proposalWpr?.memberLinks?.length ?? 0) === 1 &&
              !hasBasketWording
            const hasConcreteBundleItems =
              subItems.length >= 2 &&
              subItems.every(
                (si: any) =>
                  isNonEmptyString(si?.title_en || si?.title_ar) &&
                  (si?.each_size_value != null || si?.size_text || si?.quantity)
              ) &&
              !hasBasketWording
            if (hasConcreteSingleProduct || hasConcreteBundleItems) {
              errors.push(
                `${dec.id}: PROMOTION_ONLY_CONTRADICTION: Offer represents a concretely defined product or bundle rather than an undefined basket.`
              )
            }
          }
        }

        promotionOnlyCount++
        candidatePreviews.push({
          id: dec.id,
          action: 'promotion_only',
          titleEn: origOffer?.titleEn ?? null,
          resultingOfferCount: 0,
          reason: dec.reason,
          reviewQuestion: null
        })
        continue
      }

      if (dec.action === 'review') {
        if (!isNonEmptyString(dec.review_question)) {
          errors.push(`${dec.id}: review action requires a non-empty review_question.`)
        }
        if (!Array.isArray(dec.offers) || dec.offers.length !== 0) {
          errors.push(`${dec.id}: review action requires offers=[].`)
        }
        reviewCount++
        candidatePreviews.push({
          id: dec.id,
          action: dec.action,
          titleEn: offersByKey.get(dec.id)?.titleEn ?? null,
          resultingOfferCount: 0,
          reason: dec.reason,
          reviewQuestion: dec.review_question
        })
        continue
      }

      if (dec.review_question !== null) {
        errors.push(`${dec.id}: non-review action must have review_question=null.`)
      }
      if (dec.evidence.length === 0) {
        errors.push(`${dec.id}: ${dec.action} requires at least one inspected visual evidence entry.`)
      }

      if (dec.action === 'keep') {
        keepCount++
        if (!Array.isArray(dec.offers) || dec.offers.length !== 0) {
          errors.push(`${dec.id}: keep requires offers=[].`)
        }
        if (!supportedSet.has('price')) {
          errors.push(`${dec.id}: keep requires evidence supporting "price".`)
        }
        const origOffer = offersByKey.get(dec.id)
        if (origOffer) {
          const leafletMeta =
            params.batchManifest?.leaflets?.find((l) => l.leafletId === origOffer.leafletId)?.metadata ?? undefined
          const remainingConflicts = filterConflictsForWorKeepRevalidation(origOffer.conflictCodes)
          const check = revalidateOfferItem({
            item: {
              ...origOffer,
              priceAfter: origOffer.promoPrice,
              priceBefore: origOffer.originalPrice,
              brand: origOffer.brandEn || origOffer.brand || origOffer.brandAr,
              conflictCodes: remainingConflicts,
              productThumbLocalPath: origOffer.productThumbCropPath
            },
            leafletMetadata: leafletMeta
          })
          const qtyCheck = validateOfferQuantityConsistency(origOffer)
          if (!check.isValid || !qtyCheck.isValid) {
            const reasonsList = [
              ...check.quarantineReasons,
              ...check.blockingErrors,
              ...(!qtyCheck.isValid && qtyCheck.reason ? [qtyCheck.reason] : [])
            ]
            errors.push(`${dec.id}: keep rejected because current facts still fail validation (${reasonsList.join(', ')}).`)
          }
        }
        candidatePreviews.push({
          id: dec.id,
          action: dec.action,
          titleEn: origOffer?.titleEn ?? null,
          resultingOfferCount: 1,
          reason: dec.reason,
          reviewQuestion: null
        })
        continue
      }

      if (dec.action === 'exclude') {
        excludeCount++
        if (!Array.isArray(dec.offers) || dec.offers.length !== 0) {
          errors.push(`${dec.id}: exclude requires offers=[].`)
        }
        if (!supportedSet.has('disposition')) {
          errors.push(`${dec.id}: exclude requires evidence supporting "disposition".`)
        }
        candidatePreviews.push({
          id: dec.id,
          action: dec.action,
          titleEn: offersByKey.get(dec.id)?.titleEn ?? null,
          resultingOfferCount: 0,
          reason: dec.reason,
          reviewQuestion: null
        })
        continue
      }

      // correct or split
      if (!supportedSet.has('price') || !supportedSet.has('identity')) {
        errors.push(`${dec.id}: ${dec.action} requires evidence supporting both "price" and "identity".`)
      }
      if (!Array.isArray(dec.offers)) {
        errors.push(`${dec.id}: offers must be an array.`)
        continue
      }
      if (dec.action === 'correct' && dec.offers.length !== 1) {
        errors.push(`${dec.id}: correct requires exactly 1 offer, got ${dec.offers.length}.`)
      }
      if (dec.action === 'split' && dec.offers.length < 2) {
        errors.push(`${dec.id}: split requires 2 or more child offers, got ${dec.offers.length}.`)
      }

      const exportedPartIds = exportRecord.candidatePartIdsById[dec.id] || []
      const exportedPartSet = new Set(exportedPartIds)
      const splitCoveredParts = new Set<string>()
      const origOffer = offersByKey.get(dec.id)

      // Check existing decomposed children overlap before splitting
      if (dec.action === 'split' && origOffer) {
        const existingChildren = params.offers.filter(
          (o) =>
            (o.parentSourceOfferId === origOffer.sourceOfferId || o.recoveryParentBatchOfferKey === dec.id) &&
            o.batchOfferKey !== dec.id &&
            !o.recoveryParentBatchOfferKey
        )
        if (existingChildren.length > 0) {
          errors.push(`${dec.id}: Cannot split candidate because non-recovery decomposed children already exist (${existingChildren.map((c) => c.sourceOfferId).join(', ')}).`)
        }
      }

      for (let oIdx = 0; oIdx < dec.offers.length; oIdx++) {
        const off = dec.offers[oIdx]
        const prefix = `${dec.id}.offers[${oIdx}]`
        if (!off || typeof off !== 'object') {
          errors.push(`${prefix}: Must be an object.`)
          continue
        }
        if (!checkExactKeys(off as any, REQUIRED_OFFER_KEYS, prefix, errors)) continue

        if (!Array.isArray(off.source_parts) || off.source_parts.length === 0) {
          errors.push(`${prefix}: source_parts must be a non-empty array.`)
        } else if (dec.action === 'correct') {
          if (exportedPartIds.length === 0) {
            if (off.source_parts.length !== 1 || off.source_parts[0] !== 'whole') {
              errors.push(`${prefix}: single candidate without parts must use source_parts=["whole"].`)
            }
          } else {
            const isWhole = off.source_parts.length === 1 && off.source_parts[0] === 'whole'
            const isAllParts =
              off.source_parts.length === exportedPartIds.length &&
              exportedPartIds.every((pid) => off.source_parts.includes(pid))
            if (!isWhole && !isAllParts) {
              errors.push(`${prefix}: correct with parts must reference ["whole"] or all exported parts.`)
            }
          }
        } else if (dec.action === 'split') {
          if (exportedPartIds.length < 2) {
            errors.push(`${prefix}: split requires at least 2 exported source parts.`)
          }
          for (const sp of off.source_parts) {
            if (sp === 'whole') {
              errors.push(`${prefix}: split cannot reference "whole".`)
            } else if (!exportedPartSet.has(sp)) {
              errors.push(`${prefix}: Unknown source_part "${sp}".`)
            } else if (splitCoveredParts.has(sp)) {
              errors.push(`${prefix}: Duplicate source_part "${sp}" across split children.`)
            } else {
              splitCoveredParts.add(sp)
            }
          }
        }

        // Validate commercial snapshot
        const com = off.commercial as WorCommercialSnapshot
        if (!com || typeof com !== 'object' || !checkExactKeys(com as any, REQUIRED_COMMERCIAL_KEYS, `${prefix}.commercial`, errors)) {
          continue
        }
        if (!isNonEmptyString(com.title_en) || !isNonEmptyString(com.title_ar)) {
          errors.push(`${prefix}.commercial: title_en and title_ar must be non-empty.`)
        }
        if (!isPosFinite(com.offer_price)) {
          errors.push(`${prefix}.commercial: offer_price must be positive finite number.`)
        }
        if (com.original_price !== null) {
          if (!isPosFinite(com.original_price) || (isPosFinite(com.offer_price) && com.original_price < com.offer_price)) {
            errors.push(`${prefix}.commercial: original_price must be null or >= offer_price.`)
          }
        }
        if (!isNonEmptyString(com.price_basis) || !PRICE_BASIS_SET.has(com.price_basis)) {
          errors.push(`${prefix}.commercial: Unsupported price_basis "${String(com.price_basis)}".`)
        }
        if (com.sale_unit_type !== null && !SALE_UNIT_SET.has(String(com.sale_unit_type))) {
          errors.push(`${prefix}.commercial: Unsupported sale_unit_type "${String(com.sale_unit_type)}".`)
        }
        if (com.promo_mechanic !== null && !PROMO_MECHANIC_SET.has(String(com.promo_mechanic))) {
          errors.push(`${prefix}.commercial: Unsupported promo_mechanic "${String(com.promo_mechanic)}".`)
        }
        if (!isPosIntOrNull(com.inner_pack_count)) errors.push(`${prefix}.commercial: Invalid inner_pack_count.`)
        if (!isPosIntOrNull(com.retailer_checkout_multibuy_qty)) errors.push(`${prefix}.commercial: Invalid retailer_checkout_multibuy_qty.`)
        if (!isPosIntOrNull(com.factory_bonus_paid_qty)) errors.push(`${prefix}.commercial: Invalid factory_bonus_paid_qty.`)
        if (!isPosIntOrNull(com.factory_bonus_free_qty)) errors.push(`${prefix}.commercial: Invalid factory_bonus_free_qty.`)
        validatePairedMeasurement(com.each_size_value, com.each_size_unit, `${prefix}.commercial.each_size`, errors)
        validatePairedMeasurement(com.total_content_value, com.total_content_unit, `${prefix}.commercial.total_content`, errors)
        validatePairedMeasurement(com.factory_bonus_extra_value, com.factory_bonus_extra_unit, `${prefix}.commercial.factory_bonus_extra`, errors)
        if (com.unit_price_policy !== 'derive' && com.unit_price_policy !== 'suppress') {
          errors.push(`${prefix}.commercial: unit_price_policy must be "derive" or "suppress".`)
        }

        // Independent deterministic commercial checks
        const qtyConsistency = validateOfferQuantityConsistency({
          inner_pack_count: com.inner_pack_count,
          each_size_value: com.each_size_value,
          each_size_unit: com.each_size_unit,
          total_content_value: com.total_content_value,
          total_content_unit: com.total_content_unit,
          sale_unit_type: com.sale_unit_type,
          factory_bonus_extra_value: com.factory_bonus_extra_value,
          factory_bonus_extra_unit: com.factory_bonus_extra_unit,
          titleEn: com.title_en,
          titleAr: com.title_ar
        })
        if (!qtyConsistency.isValid) {
          errors.push(`${prefix}: ${qtyConsistency.reason || 'Commercial quantity inconsistency.'}`)
        }
        const enArMsg = detectEnArUnitVolumeConflict({
          titleEn: com.title_en,
          titleAr: com.title_ar,
          eachSizeValue: com.each_size_value,
          eachSizeUnit: com.each_size_unit,
          totalContentValue: com.total_content_value,
          totalContentUnit: com.total_content_unit,
          innerPackCount: com.inner_pack_count,
          saleUnitType: com.sale_unit_type,
          isExplicitAssorted: off.identity?.scope === 'assortment'
        })
        if (enArMsg) {
          errors.push(`${prefix}: ${enArMsg}`)
        }

        // Validate identity block & member references
        const idBlock = off.identity
        if (!idBlock || typeof idBlock !== 'object') {
          errors.push(`${prefix}.identity: identity block is required.`)
          continue
        }
        if (!VALID_SCOPES.has(idBlock.scope)) errors.push(`${prefix}.identity: Invalid scope "${String(idBlock.scope)}".`)
        if (!VALID_COVERAGES.has(idBlock.coverage)) errors.push(`${prefix}.identity: Invalid coverage "${String(idBlock.coverage)}".`)
        const idIsLeaf = leafTaxMap.get(idBlock.category)
        if (idIsLeaf === undefined) {
          errors.push(`${prefix}.identity: Unknown category "${String(idBlock.category)}".`)
        } else if (!idIsLeaf) {
          errors.push(`${prefix}.identity: Category "${idBlock.category}" is non-leaf; assign an approved leaf category.`)
        }
        if (!Array.isArray(idBlock.members) || idBlock.members.length === 0) {
          errors.push(`${prefix}.identity: members must contain at least 1 reference.`)
          continue
        }
        if (idBlock.scope === 'single' && idBlock.members.length !== 1) {
          errors.push(`${prefix}.identity: scope="single" must have exactly 1 member.`)
        }
        const offerPartSet = new Set(off.source_parts || [])
        for (const mem of idBlock.members) {
          if (!mem || typeof mem !== 'object' || !isNonEmptyString(mem.ref)) {
            errors.push(`${prefix}.identity: Member ref must be non-empty.`)
            continue
          }
          if (mem.quality !== 'supported' && mem.quality !== 'likely') {
            errors.push(`${prefix}.identity: Invalid member quality "${String(mem.quality)}".`)
          }
          if (!Array.isArray(mem.source_parts) || mem.source_parts.length === 0 || mem.source_parts.some((sp) => !offerPartSet.has(sp))) {
            errors.push(`${prefix}.identity: Member source_parts must be a non-empty subset of offer source_parts.`)
          }
          if (mem.ref.startsWith('R:')) {
            const np = newProdMap.get(mem.ref)
            if (!np) {
              errors.push(`${prefix}.identity: Referenced new_product "${mem.ref}" missing from new_products.`)
            } else {
              usedNewProductRefs.add(mem.ref)
              if (idBlock.scope === 'single' && com.each_size_value && com.each_size_unit && np.size_value && np.size_unit) {
                const cNorm = canonicalWprUnitNorm(com.each_size_value, com.each_size_unit)
                const pNorm = canonicalWprUnitNorm(np.size_value, np.size_unit)
                if (cNorm.unit && pNorm.unit && cNorm.unit === pNorm.unit && cNorm.value && pNorm.value) {
                  const maxV = Math.max(cNorm.value, pNorm.value)
                  if (Math.abs(cNorm.value - pNorm.value) / maxV > 0.05) {
                    errors.push(`${prefix}: Size ${com.each_size_value}${com.each_size_unit} conflicts with ${mem.ref} (${np.size_value}${np.size_unit}).`)
                  }
                }
              }
            }
          } else if (mem.ref.startsWith('P:') || mem.ref.startsWith('S:')) {
            if (!exportedRefsSet.has(mem.ref)) {
              errors.push(`${prefix}.identity: Referenced "${mem.ref}" was not in the exported catalog.json.`)
            } else {
              reusedRefsSet.add(mem.ref)
              if (mem.ref.startsWith('P:') && params.catalogSnapshot) {
                const dbRow = catalogSnapshotByRef.get(mem.ref)?.product
                if (!dbRow) {
                  errors.push(`${prefix}.identity: Live database product "${mem.ref}" no longer exists.`)
                } else if (idBlock.scope === 'single') {
                  // Enforce strict size/unit compatibility against live catalog entry
                  const normOfferSize = canonicalWprUnitNorm(com.each_size_value, com.each_size_unit)
                  const normDbSize = canonicalWprUnitNorm(dbRow.size_value, dbRow.size_unit)
                  if (
                    normOfferSize.unit &&
                    normDbSize.unit &&
                    normOfferSize.unit === normDbSize.unit &&
                    normOfferSize.value &&
                    normDbSize.value &&
                    Math.abs(normOfferSize.value - normDbSize.value) / Math.max(normOfferSize.value, normDbSize.value) > 0.05
                  ) {
                    errors.push(
                      `${prefix}: Commercial size ${com.each_size_value}${com.each_size_unit} conflicts with live catalog ${mem.ref} (${dbRow.size_value}${dbRow.size_unit}).`
                    )
                  }
                }
              }
            }
          } else {
            errors.push(`${prefix}.identity: Invalid ref prefix "${mem.ref}" (must start with P:, S:, or R:).`)
          }
        }
      }

      if (dec.action === 'split') {
        if (splitCoveredParts.size !== exportedPartIds.length) {
          const omitted = exportedPartIds.filter((p) => !splitCoveredParts.has(p))
          errors.push(`${dec.id}: split must cover every exported source_part completely (omitted: ${omitted.join(', ')}).`)
        }
        splitParentsCount++
        splitChildrenCreatedCount += dec.offers.length
      } else {
        correctCount++
      }

      candidatePreviews.push({
        id: dec.id,
        action: dec.action,
        titleEn: dec.offers[0]?.commercial?.title_en ?? origOffer?.titleEn ?? null,
        resultingOfferCount: dec.offers.length,
        reason: dec.reason,
        reviewQuestion: null
      })
    }

    // Check completeness of decisions across all exported candidates
    for (const expId of expectedIds) {
      if (!seenDecisionIds.has(expId)) {
        errors.push(`INCOMPLETE_RECOVERY_OUTPUT: Missing decision for candidate "${expId}".`)
      }
    }

    // Check no unused new_products exist
    for (const ref of newProdMap.keys()) {
      if (!usedNewProductRefs.has(ref)) {
        errors.push(`UNUSED_NEW_PRODUCT: "${ref}" is declared in new_products but never referenced by any decision.`)
      }
    }

    // Also suppress normWprCompact unused warning cleanly if not needed directly
    void normWprCompact

    const counts: WorImportRecord['counts'] = {
      decisionsTotal: seenDecisionIds.size,
      keepCount,
      correctCount,
      splitParentsCount,
      splitChildrenCreatedCount,
      excludeCount,
      promotionOnlyCount,
      reviewCount,
      newProductsAcceptedCount: usedNewProductRefs.size,
      reusedCatalogRefsCount: reusedRefsSet.size
    }

    return {
      valid: errors.length === 0,
      isIdempotentReplay: false,
      parsed: errors.length === 0 ? (parsed as WorOutputPayload) : null,
      exportRecord,
      catalogSnapshotByRef,
      errors,
      warnings,
      counts,
      candidatePreviews
    }
  }

  /**
   * Persists an operator exception decision (Approve, Correct, Defer, or Discard)
   * cleanly into the traceable WOR recovery overlay without mutating original
   * extraction or WPR v2.0 artifacts.
   */
  public applyOperatorExceptionAction(params: {
    batchDir: string
    offer: UnifiedBatchOffer
    action: 'approve' | 'correct' | 'defer' | 'discard'
    patch?: Partial<{
      titleEn: string
      titleAr: string
      promoPrice: number | null
      originalPrice: number | null
      price_basis: string
      sale_unit_type: string | null
      promo_mechanic: string | null
      inner_pack_count: number | null
      each_size_value: number | null
      each_size_unit: string | null
      total_content_value: number | null
      total_content_unit: string | null
      retailer_checkout_multibuy_qty: number | null
      unit_price_policy: 'derive' | 'suppress'
      categoryTaxonomyId: string | null
      reason: string | null
    }>
  }): WorRecoveryOverlayState {
    const nowIso = new Date().toISOString()
    const existing = sharedWorBatchExportService.loadOverlay(params.batchDir)
    const overlay: WorRecoveryOverlayState = existing
      ? {
          ...existing,
          updatedAt: nowIso,
          sourceDecisions: { ...existing.sourceDecisions },
          splitChildren: { ...existing.splitChildren },
          temporaryProducts: { ...existing.temporaryProducts },
          proposals: { ...existing.proposals }
        }
      : {
          schemaVersion: 'wifran.offer_recovery.overlay/1.0',
          batchId: params.offer.batchId,
          activeRecoveryId: null,
          resultSha256: null,
          updatedAt: nowIso,
          sourceDecisions: {},
          splitChildren: {},
          temporaryProducts: {},
          proposals: {}
        }

    const { offer, action, patch } = params
    const taxonomy = getApprovedTaxonomyData()
    const reasonText =
      (patch?.reason && patch.reason.trim()) ||
      (action === 'approve'
        ? 'Approved by operator exception review.'
        : action === 'correct'
          ? 'Corrected by operator exception review.'
          : action === 'defer'
            ? 'Deferred by operator.'
            : 'Discarded as non-item/invalid by operator.')

    const commercial: WorCommercialSnapshot = {
      title_en: patch?.titleEn !== undefined ? patch.titleEn.trim() : offer.titleEn,
      title_ar: patch?.titleAr !== undefined ? patch.titleAr.trim() : offer.titleAr,
      offer_price:
        patch?.promoPrice !== undefined && patch.promoPrice !== null
          ? Number(patch.promoPrice)
          : Number(offer.promoPrice ?? 0),
      original_price:
        patch?.originalPrice !== undefined ? patch.originalPrice : (offer.originalPrice ?? null),
      price_basis: (patch?.price_basis || offer.price_basis || 'each') as string,
      sale_unit_type:
        patch?.sale_unit_type !== undefined ? patch.sale_unit_type : (offer.sale_unit_type ?? null),
      promo_mechanic:
        patch?.promo_mechanic !== undefined ? patch.promo_mechanic : (offer.promotion_mechanic ?? null),
      inner_pack_count:
        patch?.inner_pack_count !== undefined ? patch.inner_pack_count : (offer.inner_pack_count ?? null),
      each_size_value:
        patch?.each_size_value !== undefined ? patch.each_size_value : (offer.each_size_value ?? null),
      each_size_unit:
        patch?.each_size_unit !== undefined ? patch.each_size_unit : (offer.each_size_unit ?? null),
      total_content_value:
        patch?.total_content_value !== undefined
          ? patch.total_content_value
          : (offer.total_content_value ?? null),
      total_content_unit:
        patch?.total_content_unit !== undefined ? patch.total_content_unit : (offer.total_content_unit ?? null),
      retailer_checkout_multibuy_qty:
        patch?.retailer_checkout_multibuy_qty !== undefined
          ? patch.retailer_checkout_multibuy_qty
          : (offer.retailer_checkout_multibuy_qty ?? null),
      factory_bonus_paid_qty: offer.factory_bonus_paid_qty ?? null,
      factory_bonus_free_qty: offer.factory_bonus_free_qty ?? null,
      factory_bonus_extra_value: null,
      factory_bonus_extra_unit: null,
      is_indivisible_sale_unit: null,
      is_uniform_size_across_variants: null,
      unit_price_policy:
        patch?.unit_price_policy ?? (offer.recoverySuppressUnitPrice ? 'suppress' : 'derive')
    }

    const parentCatIds = new Set(
      taxonomy.categories
        .map((c) => c.parent_category_unique_id)
        .filter((p): p is string => Boolean(p))
    )
    const leafCatId =
      patch?.categoryTaxonomyId &&
      taxonomy.categories.some((c) => c.category_unique_id === patch.categoryTaxonomyId) &&
      !parentCatIds.has(patch.categoryTaxonomyId)
        ? patch.categoryTaxonomyId
        : null
    if (leafCatId && overlay.proposals[offer.batchOfferKey]) {
      const existingProp = { ...overlay.proposals[offer.batchOfferKey] } as any
      existingProp.approvedTaxonomyId = leafCatId
      existingProp.approvedCategoryId = taxonomyIdToDeterministicUuid(leafCatId)
      if (existingProp.wprResolution) {
        existingProp.wprResolution = {
          ...existingProp.wprResolution,
          approvedTaxonomyId: leafCatId,
          approvedCategoryId: taxonomyIdToDeterministicUuid(leafCatId)
        }
      }
      overlay.proposals[offer.batchOfferKey] = existingProp
    }

    const mappedAction: WorSourceDecisionOverlay['action'] =
      action === 'approve'
        ? 'operator_approved'
        : action === 'correct'
          ? 'correct'
          : action === 'defer'
            ? 'operator_deferred'
            : 'operator_discarded'

    const existingDec = overlay.sourceDecisions[offer.batchOfferKey]
    const identity = existingDec?.appliedOffer?.identity ?? {
      scope: 'unknown',
      coverage: 'unknown',
      category: leafCatId || '',
      members: []
    }
    if (leafCatId) identity.category = leafCatId

    const appliedOffer: WorAppliedOfferOverlay | null =
      action === 'approve' || action === 'correct'
        ? {
            batchOfferKey: offer.batchOfferKey,
            parentBatchOfferKey: offer.recoveryParentBatchOfferKey ?? null,
            parentSourceOfferId: offer.parentSourceOfferId ?? null,
            sourceOfferId: offer.sourceOfferId,
            sourceOfferAnchor:
              offer.sourceOfferAnchor ||
              generateDurableItemAnchor({
                titleEn: commercial.title_en,
                titleAr: commercial.title_ar,
                eachSizeValue: commercial.each_size_value,
                eachSizeUnit: commercial.each_size_unit,
                innerPackCount: commercial.inner_pack_count,
                fallbackRawId: offer.sourceOfferId
              }),
            sourceParts: offer.recoverySourceParts ?? existingDec?.appliedOffer?.sourceParts ?? [],
            action: 'correct',
            commercial,
            identity
          }
        : existingDec?.appliedOffer ?? null

    // If acting directly on a split child key, update its splitChildren entry too
    if (overlay.splitChildren[offer.batchOfferKey] && appliedOffer) {
      overlay.splitChildren[offer.batchOfferKey] = {
        ...overlay.splitChildren[offer.batchOfferKey],
        commercial,
        identity
      }
    }

    overlay.sourceDecisions[offer.batchOfferKey] = {
      candidateId: offer.batchOfferKey,
      sourceOfferId: offer.sourceOfferId,
      revisionSha256: existingDec?.revisionSha256 ?? sha256Hex(offer.batchOfferKey),
      action: mappedAction,
      reason: reasonText,
      reviewQuestion: null,
      evidence: existingDec?.evidence ?? [],
      supersededBySplit: existingDec?.supersededBySplit ?? false,
      splitChildKeys: existingDec?.splitChildKeys ?? [],
      excluded: action === 'discard',
      deferredByOperator: action === 'defer',
      appliedOffer,
      resolvedAt: nowIso,
      resolvedBy: 'operator'
    }

    sharedWorBatchExportService.saveOverlayAtomic(params.batchDir, overlay)
    return overlay
  }
}

export function mergeWorRecoveryIntoManifest(
  batchDir: string,
  manifest: MatchingRunManifest | null
): MatchingRunManifest | null {
  if (!manifest) return null
  const overlay = sharedWorBatchExportService.loadOverlay(batchDir)
  const localCloseout = sharedWorBatchExportService.loadLocalCloseoutOverlay(batchDir)
  if (!overlay && !localCloseout) return manifest

  const nextProposals: Record<string, MatchingProposal> = {
    ...(manifest.proposals || {})
  }
  const nextTemporaryProducts: Record<string, TemporaryProductGroup> = {
    ...(manifest.temporaryProducts || {})
  }

  if (overlay) {
    for (const [k, prop] of Object.entries(overlay.proposals || {})) {
      nextProposals[k] = prop
    }
    // Remove superseded split parent proposals so catalog links belong cleanly to split children
    for (const [parentKey, dec] of Object.entries(overlay.sourceDecisions || {})) {
      if (dec.supersededBySplit && nextProposals[parentKey]) {
        delete nextProposals[parentKey]
      }
    }
    for (const [k, tp] of Object.entries(overlay.temporaryProducts || {})) {
      nextTemporaryProducts[k] = tp
    }
  }

  if (localCloseout?.offerAmendments) {
    for (const amendment of Object.values(localCloseout.offerAmendments)) {
      const targetTempId =
        amendment.temporaryId || nextProposals[amendment.batchOfferKey]?.temporaryId || null
      if (targetTempId && nextTemporaryProducts[targetTempId] && amendment.temporaryProductPatch) {
        const existingTp = nextTemporaryProducts[targetTempId]
        const patch = amendment.temporaryProductPatch
        nextTemporaryProducts[targetTempId] = {
          ...existingTp,
          ...(patch.productNameEn !== undefined ? { productNameEn: patch.productNameEn ?? existingTp.productNameEn } : {}),
          ...(patch.productNameAr !== undefined ? { productNameAr: patch.productNameAr ?? existingTp.productNameAr } : {}),
          ...(patch.variantOrFlavor !== undefined ? { variantOrFlavor: patch.variantOrFlavor } : {}),
          ...(patch.eachSizeValue !== undefined ? { eachSizeValue: patch.eachSizeValue } : {}),
          ...(patch.eachSizeUnit !== undefined ? { eachSizeUnit: patch.eachSizeUnit } : {}),
          ...(patch.innerPackCount !== undefined ? { innerPackCount: patch.innerPackCount } : {}),
          ...(patch.saleUnitType !== undefined ? { saleUnitType: patch.saleUnitType } : {}),
          updatedAt: amendment.updatedAt || existingTp.updatedAt
        }
      }
      const existingProp = nextProposals[amendment.batchOfferKey]
      if (existingProp && amendment.temporaryProductPatch) {
        const wprRes = (existingProp as any).wprResolution
        if (wprRes && Array.isArray(wprRes.memberLinks)) {
          nextProposals[amendment.batchOfferKey] = {
            ...existingProp,
            wprResolution: {
              ...wprRes,
              memberLinks: wprRes.memberLinks.map((m: any) => ({
                ...m,
                ...(amendment.titleEn ? { subItemTitleEn: amendment.titleEn } : {}),
                ...(amendment.titleAr ? { subItemTitleAr: amendment.titleAr } : {}),
                ...(amendment.each_size_value !== undefined ? { subItemSizeValue: amendment.each_size_value } : {}),
                ...(amendment.each_size_unit !== undefined ? { subItemSizeUnit: amendment.each_size_unit } : {}),
                ...(amendment.inner_pack_count !== undefined ? { subItemPackCount: amendment.inner_pack_count } : {})
              }))
            }
          } as MatchingProposal
        }
      }
    }
  }

  return {
    ...manifest,
    proposals: nextProposals,
    temporaryProducts: nextTemporaryProducts
  }
}

function projectCommercialOntoUnifiedOffer(params: {
  baseOffer: UnifiedBatchOffer
  commercial: WorCommercialSnapshot
  categoryTaxonomyId?: string | null
  identityScope?: 'single' | 'assortment' | 'bundle' | 'unknown'
  temporaryProducts?: Record<string, TemporaryProductGroup>
  proposal?: MatchingProposal | null
  leafletMetadata?: any
  isSplitChild?: boolean
}): UnifiedBatchOffer {
  const { baseOffer, commercial } = params
  const nextPromo = Number(commercial.offer_price)
  const nextOrig = commercial.original_price
  const discountPct =
    typeof nextOrig === 'number' && nextOrig > nextPromo && nextOrig > 0
      ? Math.round(((nextOrig - nextPromo) / nextOrig) * 100)
      : null

  const clonedCanonical = baseOffer.canonical
    ? JSON.parse(JSON.stringify(baseOffer.canonical))
    : ({} as Record<string, any>)
  if (!clonedCanonical.reconciled_v3) clonedCanonical.reconciled_v3 = {}
  if (params.isSplitChild) {
    delete clonedCanonical.reconciled_v3.sub_items
    delete clonedCanonical.sub_items
  }
  clonedCanonical.reconciled_v3.title = {
    ...(clonedCanonical.reconciled_v3.title || {}),
    title_en: commercial.title_en,
    title_ar: commercial.title_ar
  }
  clonedCanonical.reconciled_v3.pricing = {
    ...(clonedCanonical.reconciled_v3.pricing || {}),
    promo_price: nextPromo,
    original_price: nextOrig,
    price_basis: commercial.price_basis
  }
  clonedCanonical.price_terms = {
    ...(clonedCanonical.price_terms || {}),
    price_basis: commercial.price_basis,
    retailer_checkout_multibuy_qty: commercial.retailer_checkout_multibuy_qty,
    price_role_confidence:
      Number.isFinite(nextPromo) && nextPromo > 0 && commercial.price_basis !== 'unknown'
        ? 'high'
        : clonedCanonical.price_terms?.price_role_confidence ?? null
  }
  clonedCanonical.reconciled_v3.quantity_and_promo = {
    ...(clonedCanonical.reconciled_v3.quantity_and_promo || {}),
    sale_unit_type: commercial.sale_unit_type,
    promo_mechanic: commercial.promo_mechanic,
    inner_pack_count: commercial.inner_pack_count,
    each_size_value: commercial.each_size_value,
    each_size_unit: commercial.each_size_unit,
    total_content_value: commercial.total_content_value,
    total_content_unit: commercial.total_content_unit,
    retailer_checkout_multibuy_qty: commercial.retailer_checkout_multibuy_qty,
    factory_bonus_paid_qty: commercial.factory_bonus_paid_qty,
    factory_bonus_free_qty: commercial.factory_bonus_free_qty,
    factory_bonus_extra_value: commercial.factory_bonus_extra_value,
    factory_bonus_extra_unit: commercial.factory_bonus_extra_unit,
    is_indivisible_sale_unit: commercial.is_indivisible_sale_unit,
    is_uniform_size_across_variants: commercial.is_uniform_size_across_variants
  }

  let domainCategory = baseOffer.category
  const propTemp = params.proposal?.temporaryId
    ? params.temporaryProducts?.[params.proposal.temporaryId]
    : null
  if (propTemp && (propTemp as any).wprIdentityType === 'non_grocery_product') {
    domainCategory = 'non_grocery'
  } else if (propTemp && ((propTemp as any).wprIdentityType === 'packaged_product' || (propTemp as any).wprIdentityType === 'generic_product')) {
    domainCategory = 'grocery'
  }

  let nextBrand = baseOffer.brand ?? null
  let nextBrandEn = baseOffer.brandEn ?? null
  let nextBrandAr = baseOffer.brandAr ?? null
  if (propTemp && !(propTemp as any).wprUnbranded) {
    nextBrandEn = propTemp.brandNameEn || nextBrandEn
    nextBrandAr = propTemp.brandNameAr || nextBrandAr
    nextBrand = nextBrandEn || nextBrandAr || nextBrand
  } else if (params.proposal?.matchedProduct?.brand) {
    nextBrandEn = params.proposal.matchedProduct.brand
    nextBrand = params.proposal.matchedProduct.brand
  }

  const resolvedAssortmentStatus =
    params.identityScope === 'single'
      ? 'single_sku'
      : params.identityScope === 'assortment'
        ? 'multiple_variants'
        : params.identityScope === 'bundle'
          ? 'bundle'
          : baseOffer.assortment_status ?? null

  if (resolvedAssortmentStatus === 'single_sku') {
    clonedCanonical.assortment = {
      ...(clonedCanonical.assortment || {}),
      status: 'single_sku'
    }
  }

  const nextOffer: UnifiedBatchOffer = {
    ...baseOffer,
    titleEn: commercial.title_en,
    titleAr: commercial.title_ar,
    brand: nextBrand,
    brandEn: nextBrandEn,
    brandAr: nextBrandAr,
    promoPrice: nextPromo,
    originalPrice: nextOrig,
    discountPercent: discountPct,
    price_basis: commercial.price_basis as any,
    sale_unit_type: commercial.sale_unit_type,
    promotion_mechanic: commercial.promo_mechanic,
    inner_pack_count: commercial.inner_pack_count,
    each_size_value: commercial.each_size_value,
    each_size_unit: commercial.each_size_unit,
    total_content_value: commercial.total_content_value,
    total_content_unit: commercial.total_content_unit,
    retailer_checkout_multibuy_qty: commercial.retailer_checkout_multibuy_qty,
    promo_condition_quantity: commercial.retailer_checkout_multibuy_qty,
    factory_bonus_paid_qty: commercial.factory_bonus_paid_qty,
    factory_bonus_free_qty: commercial.factory_bonus_free_qty,
    assortment_status: resolvedAssortmentStatus,
    sizeOrWeight:
      commercial.each_size_value && commercial.each_size_unit
        ? `${commercial.each_size_value} ${commercial.each_size_unit}`
        : commercial.total_content_value && commercial.total_content_unit
          ? `${commercial.total_content_value} ${commercial.total_content_unit}`
          : null,
    category: domainCategory,
    recoverySuppressUnitPrice: commercial.unit_price_policy === 'suppress',
    warnings: filterWarningsForWorResolution(baseOffer.warnings, commercial.unit_price_policy === 'suppress'),
    conflictCodes: [],
    quarantineReasons: [],
    blockingErrors: [],
    canonical: clonedCanonical
  }

  if (params.categoryTaxonomyId) {
    ;(nextOffer as any).approvedTaxonomyId = params.categoryTaxonomyId
  }

  const { normalizedOffer: preNorm } = applyAuthoritativeOfferNormalization(nextOffer)
  const normalized = normalizeOfferQuantityAndSize(preNorm)
  Object.assign(nextOffer, normalized)

  const reval = revalidateOfferItem({
    item: {
      ...nextOffer,
      priceAfter: nextOffer.promoPrice,
      priceBefore: nextOffer.originalPrice,
      brand: nextOffer.brandEn || nextOffer.brand || nextOffer.brandAr,
      conflictCodes: [],
      productThumbLocalPath: nextOffer.productThumbCropPath
    },
    leafletMetadata: params.leafletMetadata
  })
  nextOffer.conflictCodes = reval.conflictCodes
  nextOffer.quarantineReasons = reval.quarantineReasons
  nextOffer.blockingErrors = reval.blockingErrors

  if (!params.isSplitChild) {
    const parentCompoundMsg = detectUnsplitMultiPriceCompoundOffer({ offer: baseOffer })
    if (parentCompoundMsg) {
      if (!nextOffer.conflictCodes.includes('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')) {
        nextOffer.conflictCodes.push('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')
      }
      if (!nextOffer.quarantineReasons.includes('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')) {
        nextOffer.quarantineReasons.push('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')
      }
      if (!nextOffer.blockingErrors.includes(parentCompoundMsg)) {
        nextOffer.blockingErrors.push(parentCompoundMsg)
      }
    }
  }

  if (commercial.unit_price_policy === 'suppress') {
    ;(nextOffer as any).unitPrice = null
    ;(nextOffer as any).pricePerUnit = null
    ;(nextOffer as any).unitPriceBasis = null
    nextOffer.conflictCodes = nextOffer.conflictCodes.filter(
      (c) => !/UNIT|QUANTITY|PACK|MULTI_VARIANT|WEIGHT_RANGE|INCOMPLETE_VISIBLE_ASSORTMENT/i.test(String(c))
    )
    nextOffer.quarantineReasons = nextOffer.quarantineReasons.filter(
      (c) => !/UNIT|QUANTITY|PACK|MULTI_VARIANT|WEIGHT_RANGE|INCOMPLETE_VISIBLE_ASSORTMENT/i.test(String(c))
    )
    nextOffer.blockingErrors = nextOffer.blockingErrors.filter(
      (c) =>
        !/UNIT|QUANTITY|PACK|MULTI_VARIANT|WEIGHT_RANGE|INCOMPLETE_VISIBLE_ASSORTMENT/i.test(String(c)) ||
        /compound|independent prices/i.test(String(c))
    )
  }

  return nextOffer
}

function applyLocalCloseoutToOffer(
  offer: UnifiedBatchOffer,
  localCloseout: WorLocalCloseoutOverlayState | null
): UnifiedBatchOffer {
  if (!localCloseout) return offer
  let next = offer

  const amendment = localCloseout.offerAmendments?.[offer.batchOfferKey]
  if (amendment) {
    const clonedCanonical = next.canonical ? JSON.parse(JSON.stringify(next.canonical)) : ({} as Record<string, any>)
    if (!clonedCanonical.reconciled_v3) clonedCanonical.reconciled_v3 = {}
    clonedCanonical.reconciled_v3.title = {
      ...(clonedCanonical.reconciled_v3.title || {}),
      ...(amendment.titleEn !== undefined ? { title_en: amendment.titleEn } : {}),
      ...(amendment.titleAr !== undefined ? { title_ar: amendment.titleAr } : {})
    }
    clonedCanonical.reconciled_v3.quantity_and_promo = {
      ...(clonedCanonical.reconciled_v3.quantity_and_promo || {}),
      ...(amendment.sale_unit_type !== undefined ? { sale_unit_type: amendment.sale_unit_type } : {}),
      ...(amendment.inner_pack_count !== undefined ? { inner_pack_count: amendment.inner_pack_count } : {}),
      ...(amendment.each_size_value !== undefined ? { each_size_value: amendment.each_size_value } : {}),
      ...(amendment.each_size_unit !== undefined ? { each_size_unit: amendment.each_size_unit } : {}),
      ...(amendment.total_content_value !== undefined ? { total_content_value: amendment.total_content_value } : {}),
      ...(amendment.total_content_unit !== undefined ? { total_content_unit: amendment.total_content_unit } : {})
    }
    if (clonedCanonical.product) {
      clonedCanonical.product = {
        ...clonedCanonical.product,
        ...(amendment.titleEn !== undefined ? { product_name_en: amendment.titleEn, title_en: amendment.titleEn } : {}),
        ...(amendment.titleAr !== undefined ? { product_name_ar: amendment.titleAr, title_ar: amendment.titleAr } : {}),
        ...(amendment.variantOrFlavor !== undefined ? { variant_or_flavor: amendment.variantOrFlavor } : {})
      }
    }
    next = {
      ...next,
      ...(amendment.titleEn !== undefined ? { titleEn: amendment.titleEn ?? next.titleEn } : {}),
      ...(amendment.titleAr !== undefined ? { titleAr: amendment.titleAr ?? next.titleAr } : {}),
      ...(amendment.variantOrFlavor !== undefined ? { variantOrFlavor: amendment.variantOrFlavor } : {}),
      ...(amendment.sale_unit_type !== undefined ? { sale_unit_type: amendment.sale_unit_type } : {}),
      ...(amendment.inner_pack_count !== undefined ? { inner_pack_count: amendment.inner_pack_count } : {}),
      ...(amendment.each_size_value !== undefined ? { each_size_value: amendment.each_size_value } : {}),
      ...(amendment.each_size_unit !== undefined ? { each_size_unit: amendment.each_size_unit } : {}),
      ...(amendment.total_content_value !== undefined ? { total_content_value: amendment.total_content_value } : {}),
      ...(amendment.total_content_unit !== undefined ? { total_content_unit: amendment.total_content_unit } : {}),
      ...(amendment.sizeOrWeight !== undefined ? { sizeOrWeight: amendment.sizeOrWeight } : {}),
      canonical: clonedCanonical
    }
  }

  const promoOnly = localCloseout.promotionOnlyDispositions?.[offer.batchOfferKey]
  if (promoOnly) {
    next = {
      ...next,
      promotionOnly: true,
      promotionOnlyKind: promoOnly.kind,
      promotionOnlyReason: promoOnly.reason,
      recoveryReviewQuestion: null,
      recoveryExcluded: false,
      recoveryDeferred: false
    }
  }

  return next
}

export function applyWorRecoveryOverlayToOffers(params: {
  batchDir: string
  offers: UnifiedBatchOffer[]
  manifest?: BatchManifest | null
  matchingManifest?: MatchingRunManifest | null
}): UnifiedBatchOffer[] {
  const overlay = sharedWorBatchExportService.loadOverlay(params.batchDir)
  const localCloseout = sharedWorBatchExportService.loadLocalCloseoutOverlay(params.batchDir)
  if (!overlay && !localCloseout) {
    if (!params.matchingManifest) return params.offers
    const overlapRes = resolveIntraBatchSameProductPriceOverlaps({
      offers: params.offers,
      manifest: params.matchingManifest
    })
    return params.offers.map((o) =>
      overlapRes.supersededByBatchOfferKey[o.batchOfferKey]
        ? { ...o, supersededDuplicate: overlapRes.supersededByBatchOfferKey[o.batchOfferKey] }
        : o
    )
  }

  const finalizeOffers = (rawResult: UnifiedBatchOffer[]): UnifiedBatchOffer[] => {
    const withLocal = localCloseout
      ? rawResult.map((o) => applyLocalCloseoutToOffer(o, localCloseout))
      : rawResult
    if (!params.matchingManifest) return withLocal
    const overlapRes = resolveIntraBatchSameProductPriceOverlaps({
      offers: withLocal,
      manifest: params.matchingManifest
    })
    return withLocal.map((o) =>
      overlapRes.supersededByBatchOfferKey[o.batchOfferKey]
        ? { ...o, supersededDuplicate: overlapRes.supersededByBatchOfferKey[o.batchOfferKey] }
        : o
    )
  }

  if (!overlay) {
    return finalizeOffers(params.offers)
  }

  const leafletMetaById = new Map<string, any>()
  for (const l of params.manifest?.leaflets || []) {
    leafletMetaById.set(l.leafletId, l.metadata)
  }

  const lookupPublishedState = (batchOfferKey: string, offer: UnifiedBatchOffer) => {
    const pubMap = params.manifest?.publishedOffers
    if (!pubMap) return null
    if (pubMap[batchOfferKey]) return pubMap[batchOfferKey]
    const parts = batchOfferKey.split(':')
    if (parts.length >= 4) {
      const targetSuffixSourceId = parts.slice(3).join(':')
      const found = Object.entries(pubMap).find(([k]) => {
        const kp = k.split(':')
        return kp.length >= 4 && kp[1] === offer.leafletId && kp[2] === String(offer.sourcePage) && kp.slice(3).join(':') === targetSuffixSourceId
      })
      if (found) return found[1]
    }
    return null
  }

  const result: UnifiedBatchOffer[] = []
  for (const offer of params.offers) {
    const dec = overlay.sourceDecisions[offer.batchOfferKey]
    if (!dec) {
      result.push(offer)
      continue
    }

    if (dec.supersededBySplit && dec.splitChildKeys.length > 0) {
      result.push({
        ...offer,
        supersededByRecoverySplit: true,
        recoveryOverlayAction: 'split',
        recoveryOverlayReason: dec.reason
      })
      for (const childKey of dec.splitChildKeys) {
        const childOv = overlay.splitChildren[childKey]
        if (!childOv) continue
        const childDec = overlay.sourceDecisions[childKey]
        if (childDec?.excluded) {
          const baseExcluded = projectCommercialOntoUnifiedOffer({
            baseOffer: {
              ...offer,
              batchOfferKey: childKey,
              sourceOfferId: childOv.sourceOfferId,
              sourceOfferAnchor: childOv.sourceOfferAnchor,
              parentSourceOfferId: offer.sourceOfferId,
              recoveryParentBatchOfferKey: offer.batchOfferKey,
              recoverySourceParts: childOv.sourceParts
            },
            commercial: childOv.commercial,
            categoryTaxonomyId: childOv.identity.category,
            identityScope: childOv.identity.scope,
            temporaryProducts: overlay.temporaryProducts,
            proposal: overlay.proposals[childKey] ?? null,
            leafletMetadata: leafletMetaById.get(offer.leafletId),
            isSplitChild: true
          })
          result.push({
            ...baseExcluded,
            recoveryExcluded: true,
            recoveryOverlayAction: childDec.action,
            recoveryOverlayReason: childDec.reason
          })
          continue
        }
        const effectiveApplied = childDec?.appliedOffer ?? childOv
        const pubState = lookupPublishedState(childKey, offer)
        const childOffer = projectCommercialOntoUnifiedOffer({
          baseOffer: {
            ...offer,
            batchOfferKey: childKey,
            sourceOfferId: childOv.sourceOfferId,
            sourceOfferAnchor: childOv.sourceOfferAnchor,
            parentSourceOfferId: offer.sourceOfferId,
            recoveryParentBatchOfferKey: offer.batchOfferKey,
            recoverySourceParts: childOv.sourceParts,
            publicationState: pubState,
            status: pubState?.state === 'published' ? 'published' : 'extracted'
          },
          commercial: effectiveApplied.commercial,
          categoryTaxonomyId: effectiveApplied.identity.category,
          identityScope: effectiveApplied.identity.scope,
          temporaryProducts: overlay.temporaryProducts,
          proposal: overlay.proposals[childKey] ?? null,
          leafletMetadata: leafletMetaById.get(offer.leafletId),
          isSplitChild: true
        })
        childOffer.recoveryOverlayAction = childDec?.action ?? 'split'
        childOffer.recoveryOverlayReason = childDec?.reason ?? dec.reason
        childOffer.recoveryReviewQuestion = null
        childOffer.recoveryDeferred = Boolean(childDec?.deferredByOperator)
        childOffer.recoveryExcluded = Boolean(childDec?.excluded)
        result.push(childOffer)
      }
      continue
    }

    if (dec.excluded || dec.action === 'exclude' || dec.action === 'operator_discarded') {
      result.push({
        ...offer,
        recoveryExcluded: true,
        recoveryDeferred: false,
        recoveryOverlayAction: dec.action,
        recoveryOverlayReason: dec.reason,
        recoveryReviewQuestion: null
      })
      continue
    }

    if (dec.deferredByOperator || dec.action === 'operator_deferred') {
      result.push({
        ...offer,
        recoveryDeferred: true,
        recoveryExcluded: false,
        recoveryOverlayAction: 'operator_deferred',
        recoveryOverlayReason: dec.reason,
        recoveryReviewQuestion: null
      })
      continue
    }

    if (dec.action === 'promotion_only' || dec.promotionOnly) {
      result.push({
        ...offer,
        promotionOnly: true,
        promotionOnlyKind:
          dec.promotionOnlyKind ??
          (dec.promotionOnlyCode === 'UNDEFINED_BASKET'
            ? 'undefined_basket_promotion'
            : 'percentage_only_promotion'),
        promotionOnlyReason: dec.promotionOnlyReason ?? dec.reason,
        recoveryOverlayAction: 'promotion_only',
        recoveryOverlayReason: dec.reason,
        recoveryReviewQuestion: null,
        recoveryExcluded: false,
        recoveryDeferred: false
      })
      continue
    }

    if (dec.action === 'review') {
      result.push({
        ...offer,
        recoveryOverlayAction: 'review',
        recoveryOverlayReason: dec.reason,
        recoveryReviewQuestion: dec.reviewQuestion,
        recoveryExcluded: false,
        recoveryDeferred: false
      })
      continue
    }

    if ((dec.action === 'correct' || dec.action === 'keep' || dec.action === 'operator_approved') && dec.appliedOffer) {
      const updated = projectCommercialOntoUnifiedOffer({
        baseOffer: offer,
        commercial: dec.appliedOffer.commercial,
        categoryTaxonomyId: dec.appliedOffer.identity.category,
        identityScope: dec.appliedOffer.identity.scope,
        temporaryProducts: overlay.temporaryProducts,
        proposal: overlay.proposals[offer.batchOfferKey] ?? null,
        leafletMetadata: leafletMetaById.get(offer.leafletId)
      })
      updated.recoveryOverlayAction = dec.action
      updated.recoveryOverlayReason = dec.reason
      updated.recoveryReviewQuestion = null
      updated.recoveryExcluded = false
      updated.recoveryDeferred = false
      result.push(updated)
      continue
    }

    if (dec.action === 'keep') {
      const remainingConflicts = filterConflictsForWorKeepRevalidation(offer.conflictCodes)
      const keepReval = revalidateOfferItem({
        item: {
          ...offer,
          priceAfter: offer.promoPrice,
          priceBefore: offer.originalPrice,
          brand: offer.brandEn || offer.brand || offer.brandAr,
          conflictCodes: remainingConflicts,
          productThumbLocalPath: offer.productThumbCropPath
        },
        leafletMetadata: leafletMetaById.get(offer.leafletId)
      })
      const cleanedWarnings = filterWarningsForWorResolution(offer.warnings, offer.recoverySuppressUnitPrice)
      result.push({
        ...offer,
        warnings: cleanedWarnings,
        conflictCodes: keepReval.conflictCodes,
        quarantineReasons: keepReval.quarantineReasons,
        blockingErrors: keepReval.blockingErrors,
        recoveryOverlayAction: 'keep',
        recoveryOverlayReason: dec.reason,
        recoveryReviewQuestion: null,
        recoveryExcluded: false,
        recoveryDeferred: false
      })
      continue
    }

    result.push({
      ...offer,
      recoveryOverlayAction: dec.action,
      recoveryOverlayReason: dec.reason,
      recoveryReviewQuestion: dec.reviewQuestion
    })
  }

  return finalizeOffers(result)
}

export const sharedWorRecoveryImportService = new WorRecoveryImportService()

import fs from 'node:fs'
import path from 'node:path'
import type { BatchManifest, UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import type { MatchingProposal, MatchingRunManifest } from '../../shared/types/catalogMatching'
import type { WprResolutionSessionState } from '../../shared/types/productResolutionV2'
import {
  WOR_INPUT_SCHEMA_VERSION,
  WOR_INPUT_SCHEMA_VERSION_1_0,
  WOR_POLICY_VERSION,
  WOR_SUPPORTED_ENUMS,
  type WorCatalogEntry,
  type WorExportRecord,
  type WorExportResult,
  type WorSupportedProtocolVersion,
  type WorInputCandidate,
  type WorInputImage,
  type WorInputManifest,
  type WorInputPart,
  type WorLocalCloseoutOverlayState,
  type WorRecoveryOverlayState,
  type WorRecoverySessionState,
  type WorSnapshot,
  type WorTaxonomyEntry
} from '../../shared/types/offerRecoveryV1'
import { summarizeBatchReviewTriage } from '../../shared/utils/reviewTriageClassifier'
import { computeBatchWorkflowState } from '../../shared/utils/batchWorkflowState'
import {
  computeDocumentIdFromFingerprint,
  generateDurableItemAnchor
} from '../../shared/utils/sourceIdentityAndDuplicateUtils'
import type { SqlQueryable } from '../db/schemaCompatibilityService'
import { serializePythonCompatibleJson, sha256Hex } from './pythonCompatibleSerializer'
import { getApprovedTaxonomyData } from './taxonomyV1Registry'
import { sharedWprBatchExportService, type WprCatalogSnapshotData } from './wprBatchExportService'
import { loadSystemRuntimeState } from './wprSessionEpochGuard'
import { buildZipBuffer, sanitizeZipEntryName } from './wprZipArchive'

function sanitizeAbsolutePathsDeep(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    // Strip Windows drive paths or POSIX local workspace paths cleanly while keeping non-path strings intact
    if (/^[a-zA-Z]:[\\/]/.test(value) || /^\/(?:Users|home|tmp|var|opt)\//.test(value)) {
      return value.includes('\\') ? path.win32.basename(value) : path.basename(value)
    }
    return value
  }
  if (typeof value !== 'object') return value
  if (seen.has(value as object)) return null
  seen.add(value as object)
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAbsolutePathsDeep(item, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue
    if (
      k === 'offerCardCropPath' ||
      k === 'productThumbCropPath' ||
      k === 'originalPageImagePath' ||
      k === 'sourcePdfPath' ||
      k === 'workspacePath' ||
      k === 'croppedEvidenceLocalPath' ||
      k === 'productThumbLocalPath' ||
      k === 'source_evidence_ref_internal'
    ) {
      out[k] =
        typeof v === 'string' && v
          ? v.includes('\\')
            ? path.win32.basename(v)
            : path.basename(v)
          : null
      continue
    }
    out[k] = sanitizeAbsolutePathsDeep(v, seen)
  }
  return out
}

function safeFileSlug(raw: string): string {
  return String(raw || 'item')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96) || 'item'
}

export function isConfirmedWprNonItem(proposal?: MatchingProposal | null): boolean {
  const wpr = (proposal as any)?.wprResolution
  return Boolean(wpr && (wpr.status === 'non_item' || wpr.autoExcludedNonItem))
}

export function selectRecoveryCandidates(params: {
  offers: UnifiedBatchOffer[]
  matchingManifest: MatchingRunManifest | null
  wprSession?: WprResolutionSessionState | null
  overlay?: WorRecoveryOverlayState | null
  includeReviewDecisions?: boolean
}): {
  candidates: UnifiedBatchOffer[]
  confirmedNonItemOffers: UnifiedBatchOffer[]
  alreadyReadyOffers: UnifiedBatchOffer[]
} {
  const { offers, matchingManifest, wprSession, overlay, includeReviewDecisions = true } = params
  // Operate strictly on original source offers (exclude overlay split children from parent selection)
  const sourceOffers = offers.filter((o) => !o.recoveryParentBatchOfferKey)
  const recoverableExcludedKeys = new Set(
    (wprSession?.excludedOffers || [])
      .filter((e) => e.recoverableForReexport === true)
      .map((e) => e.batchOfferKey)
  )
  const triage = summarizeBatchReviewTriage({
    offers: sourceOffers,
    manifest: matchingManifest,
    targetDatabaseContext: matchingManifest?.matchingDatabaseContext || 'PRODUCTION_UI'
  })

  const candidates: UnifiedBatchOffer[] = []
  const confirmedNonItemOffers: UnifiedBatchOffer[] = []
  const alreadyReadyOffers: UnifiedBatchOffer[] = []

  for (const offer of sourceOffers) {
    const tr = triage.byOfferKey[offer.batchOfferKey]
    const prop = matchingManifest?.proposals?.[offer.batchOfferKey] ?? null
    const overlayDec = overlay?.sourceDecisions?.[offer.batchOfferKey]

    if (overlayDec?.supersededBySplit || offer.supersededByRecoverySplit) {
      continue
    }
    if (overlayDec?.action === 'exclude' || overlayDec?.action === 'operator_discarded' || overlayDec?.excluded) {
      confirmedNonItemOffers.push(offer)
      continue
    }
    if (overlayDec?.action === 'promotion_only' || overlayDec?.promotionOnly || offer.promotionOnly) {
      continue
    }
    if (isConfirmedWprNonItem(prop)) {
      confirmedNonItemOffers.push(offer)
      continue
    }
    if ((tr?.isPublished || tr?.category === 'ready') && !recoverableExcludedKeys.has(offer.batchOfferKey)) {
      alreadyReadyOffers.push(offer)
      continue
    }
    if (overlayDec?.action === 'operator_deferred' || overlayDec?.deferredByOperator) {
      continue
    }
    if (!includeReviewDecisions && overlayDec?.action === 'review') {
      continue
    }
    candidates.push(offer)
  }

  candidates.sort((a, b) => a.batchOfferKey.localeCompare(b.batchOfferKey))
  return { candidates, confirmedNonItemOffers, alreadyReadyOffers }
}

function buildCandidateParts(offer: UnifiedBatchOffer): WorInputPart[] {
  const v3: Record<string, any> = (offer.canonical as any)?.reconciled_v3 || {}
  const subItems: any[] = Array.isArray(v3.sub_items) ? v3.sub_items : []
  const parts: WorInputPart[] = []
  const usedIds = new Set<string>()

  const pushPart = (rawId: string, evidence: Record<string, any>) => {
    let base = safeFileSlug(rawId || `part_${parts.length + 1}`)
    if (!base || base.toLowerCase() === 'whole') {
      base = `part_${parts.length + 1}`
    }
    let uniq = base
    let suffix = 2
    while (usedIds.has(uniq)) {
      uniq = `${base}_${suffix++}`
    }
    usedIds.add(uniq)
    parts.push({ id: uniq, evidence })
  }

  if (subItems.length > 0) {
    // Emit parts when multi-item / compound OR any sub_item carries distinct commercial facts
    const hasMultipleOrIndependent =
      subItems.length >= 2 ||
      subItems.some(
        (s) =>
          s?.independent_promo_price != null ||
          s?.independent_original_price != null ||
          Boolean(s?.name_en) ||
          Boolean(s?.variant_or_flavor)
      )
    if (subItems.length >= 2 || (hasMultipleOrIndependent && (offer.assortment_status === 'explicit_assortment' || offer.assortment_status === 'unsplit_assortment'))) {
      subItems.forEach((s, idx) => {
        const refToken = s?.sub_item_ref ?? s?.ref ?? String(idx + 1)
        pushPart(`sub_${refToken}`, sanitizeAbsolutePathsDeep({
          sub_item_ref: String(refToken),
          name_en: s?.name_en ?? s?.product_name_en ?? null,
          name_ar: s?.name_ar ?? s?.product_name_ar ?? null,
          brand_en: s?.brand_en ?? null,
          brand_ar: s?.brand_ar ?? null,
          variant_or_flavor: s?.variant_or_flavor ?? null,
          size_value: s?.size_value ?? s?.each_size_value ?? null,
          size_unit: s?.size_unit ?? s?.each_size_unit ?? null,
          pack_count: s?.pack_count ?? s?.manufacturer_pack_count ?? null,
          independent_promo_price: s?.independent_promo_price ?? null,
          independent_original_price: s?.independent_original_price ?? null,
          promo_conditions: s?.promo_conditions ?? null,
          printed_retailer_sku_code: s?.printed_retailer_sku_code ?? null,
          note: s?.note ?? null
        }) as Record<string, any>)
      })
    }
  }

  return parts
}

export function buildApprovedTaxonomySnapshot(): WorTaxonomyEntry[] {
  const data = getApprovedTaxonomyData()
  const parentsWithChildren = new Set<string>()
  for (const cat of data.categories) {
    if (cat.parent_category_unique_id) {
      parentsWithChildren.add(cat.parent_category_unique_id)
    }
  }
  return data.categories.map((cat) => ({
    id: cat.category_unique_id,
    is_leaf: !parentsWithChildren.has(cat.category_unique_id),
    name_en: cat.category_name,
    name_ar: cat.category_name_ar
  }))
}

export class WorBatchExportService {
  public getWorDir(batchDir: string): string {
    return path.join(batchDir, 'wor-v1')
  }

  public getSessionPath(batchDir: string): string {
    return path.join(this.getWorDir(batchDir), 'session.json')
  }

  public getOverlayPath(batchDir: string): string {
    return path.join(this.getWorDir(batchDir), 'recovery-overlay.json')
  }

  public getLocalCloseoutPath(batchDir: string): string {
    return path.join(this.getWorDir(batchDir), 'local-closeout-overlay.json')
  }

  public loadLocalCloseoutOverlay(batchDir: string): WorLocalCloseoutOverlayState | null {
    const p = this.getLocalCloseoutPath(batchDir)
    if (!fs.existsSync(p)) return null
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as WorLocalCloseoutOverlayState
      if (parsed?.schemaVersion !== 'wifran.offer_recovery.local_closeout/1.0') return null
      return parsed
    } catch {
      return null
    }
  }

  public saveLocalCloseoutOverlayAtomic(batchDir: string, overlay: WorLocalCloseoutOverlayState): void {
    const dir = this.getWorDir(batchDir)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const target = this.getLocalCloseoutPath(batchDir)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(overlay, null, 2), 'utf8')
    fs.renameSync(tmp, target)
  }

  public loadSession(batchDir: string): WorRecoverySessionState | null {
    const p = this.getSessionPath(batchDir)
    if (!fs.existsSync(p)) return null
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as WorRecoverySessionState
    } catch {
      return null
    }
  }

  public saveSessionAtomic(batchDir: string, session: WorRecoverySessionState): void {
    const dir = this.getWorDir(batchDir)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const target = this.getSessionPath(batchDir)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8')
    fs.renameSync(tmp, target)
  }

  public loadOverlay(batchDir: string): WorRecoveryOverlayState | null {
    const p = this.getOverlayPath(batchDir)
    if (!fs.existsSync(p)) return null
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as WorRecoveryOverlayState
    } catch {
      return null
    }
  }

  public saveOverlayAtomic(batchDir: string, overlay: WorRecoveryOverlayState): void {
    const dir = this.getWorDir(batchDir)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const target = this.getOverlayPath(batchDir)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(overlay, null, 2), 'utf8')
    fs.renameSync(tmp, target)
  }

  public async exportRecoveryPackage(params: {
    batchId: string
    batchDir: string
    offers: UnifiedBatchOffer[]
    batchManifest?: BatchManifest | null
    matchingManifest?: MatchingRunManifest | null
    wprSession?: WprResolutionSessionState | null
    databaseContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    catalogSnapshot: WprCatalogSnapshotData
    pgClient?: SqlQueryable | null
    allowOfflineEmptyCatalog?: boolean
    protocolVersion?: WorSupportedProtocolVersion
    recoveryIdOverride?: string
    saveToPath?: string | null
  }): Promise<WorExportResult> {
    const targetProtocol: WorSupportedProtocolVersion = params.protocolVersion === '1.0' ? '1.0' : '1.1'
    const targetInputSchemaVersion =
      targetProtocol === '1.0' ? WOR_INPUT_SCHEMA_VERSION_1_0 : WOR_INPUT_SCHEMA_VERSION
    const wprSession = params.wprSession ?? sharedWprBatchExportService.loadSession(params.batchDir)
    let effectiveBatchManifest: BatchManifest | null = params.batchManifest ?? null
    if (!effectiveBatchManifest) {
      const manifestPath = path.join(params.batchDir, 'batch-manifest.json')
      if (fs.existsSync(manifestPath)) {
        try {
          effectiveBatchManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BatchManifest
        } catch {
          effectiveBatchManifest = null
        }
      }
    }

    const wfState = computeBatchWorkflowState({
      batchManifest: effectiveBatchManifest,
      wprSession,
      matchingManifest: params.matchingManifest,
      currentOffers: params.offers
    })
    if (effectiveBatchManifest && wfState.extraction.isRunning) {
      throw new Error(
        'WOR_PREMATURE_EXTRACTION_RUNNING: Cannot compute WOR candidates or export ZIP while extraction is active.'
      )
    }
    if (effectiveBatchManifest && !wfState.extraction.isComplete) {
      throw new Error(
        `WOR_PREMATURE_INCOMPLETE_EXTRACTION: Cannot compute WOR candidates or export ZIP while extraction has failed or incomplete pages (${wfState.extraction.blockingReasons.join(', ')}).`
      )
    }
    if (!wfState.wpr.isComplete || !wfState.wor.canEvaluateCandidates) {
      throw new Error(
        `WOR_PREMATURE_WPR_INCOMPLETE: WOR candidate selection and ZIP export are blocked until all Product Resolver v2.0 batches are imported, validated, and reconciled (${wfState.wpr.blockingReasons.join(', ')}).`
      )
    }

    const worDir = this.getWorDir(params.batchDir)
    const exportsDir = path.join(worDir, 'exports')
    if (!fs.existsSync(exportsDir)) fs.mkdirSync(exportsDir, { recursive: true })

    const overlay = this.loadOverlay(params.batchDir)
    const existingSession = this.loadSession(params.batchDir)
    const extractionSessionId =
      wprSession?.extractionSessionId ||
      existingSession?.extractionSessionId ||
      `sess_${sha256Hex(params.batchId).slice(0, 12)}`

    const runtimeState = await loadSystemRuntimeState(params.pgClient, {
      allowPre024LegacyFallback: Boolean(params.allowOfflineEmptyCatalog)
    })

    const { candidates, confirmedNonItemOffers, alreadyReadyOffers } = selectRecoveryCandidates({
      offers: params.offers,
      matchingManifest: params.matchingManifest ?? null,
      wprSession,
      overlay
    })

    const nowIso = new Date().toISOString()

    if (candidates.length === 0) {
      const skippedSession: WorRecoverySessionState = {
        schemaVersion: 'wifran.offer_recovery.session/1.0',
        batchId: params.batchId,
        extractionSessionId,
        databaseContext: params.databaseContext,
        exports: existingSession?.exports || [],
        imports: existingSession?.imports || [],
        activeRecoveryId: existingSession?.activeRecoveryId || null,
        candidateSelectionCount: 0,
        skippedNoCandidates: true,
        updatedAt: nowIso
      }
      this.saveSessionAtomic(params.batchDir, skippedSession)
      return {
        exported: false,
        skippedNoCandidates: true,
        message: 'No remaining recovery candidates require WOR processing (automatically skipped).',
        exportRecord: null,
        session: skippedSession
      }
    }

    const triageAll = summarizeBatchReviewTriage({
      offers: params.offers.filter((o) => !o.recoveryParentBatchOfferKey),
      manifest: params.matchingManifest ?? null,
      targetDatabaseContext: params.databaseContext
    })

    const leafletById = new Map((params.batchManifest?.leaflets || []).map((l) => [l.leafletId, l]))

    const candidateZipEntries: Array<{ name: string; data: Buffer }> = []
    const addedArchivePaths = new Set<string>()
    const dedupPagePathMap = new Map<string, { zipPath: string; sha: string }>()
    const fileShaMap: Record<string, string> = {}

    const addBinaryEntry = (relPath: string, buf: Buffer): string => {
      const clean = sanitizeZipEntryName(relPath)
      const sha = sha256Hex(buf)
      if (!addedArchivePaths.has(clean)) {
        addedArchivePaths.add(clean)
        candidateZipEntries.push({ name: clean, data: buf })
        fileShaMap[clean] = sha
      }
      return sha
    }

    const taxonomyEntries = buildApprovedTaxonomySnapshot()

    // Collect relevant P: permanent DB products & S: staged WPR products
    const referencedCandidateTempIds = new Set<string>()
    const relevantTaxIds = new Set<string>()
    const relevantBrandNorms = new Set<string>()
    const relevantTextBlobs: string[] = []
    for (const c of candidates) {
      const prop = params.matchingManifest?.proposals?.[c.batchOfferKey] as any
      if (prop?.temporaryId) referencedCandidateTempIds.add(String(prop.temporaryId))
      const links = Array.isArray(prop?.wprResolution?.memberLinks) ? prop.wprResolution.memberLinks : []
      for (const l of links) {
        if (l?.reconciledTemporaryKey) referencedCandidateTempIds.add(String(l.reconciledTemporaryKey))
        if (l?.approvedTaxonomyId) relevantTaxIds.add(String(l.approvedTaxonomyId))
      }
      if (prop?.wprResolution?.approvedTaxonomyId) {
        relevantTaxIds.add(String(prop.wprResolution.approvedTaxonomyId))
      }
      const b = String(c.brandEn || c.brand || c.brandAr || '').trim().toLowerCase()
      if (b) relevantBrandNorms.add(b)
      const subTitles = Array.isArray((c.canonical as any)?.reconciled_v3?.sub_items)
        ? (c.canonical as any).reconciled_v3.sub_items.map((s: any) => `${s?.title_en || ''} ${s?.title_ar || ''}`).join(' ')
        : ''
      relevantTextBlobs.push(`${c.titleEn || ''} ${c.titleAr || ''} ${subTitles}`.toLowerCase())
    }
    const combinedCandidateText = relevantTextBlobs.join('\n')

    const brandMap = new Map((params.catalogSnapshot.brands || []).map((b) => [String(b.id), b]))
    const catalogEntries: WorCatalogEntry[] = []
    const exportedCatalogRefs = new Set<string>()

    for (const p of [...(params.catalogSnapshot.products || [])].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
      const ref = `P:${p.id}`
      if (exportedCatalogRefs.has(ref)) continue
      exportedCatalogRefs.add(ref)
      const brandObj = p.brand_id ? brandMap.get(String(p.brand_id)) : null
      catalogEntries.push({
        ref,
        product: {
          product_id: p.id,
          name_en: p.name_en ?? null,
          name_ar: p.name_ar ?? null,
          brand_en: brandObj?.name_en ?? p.brand_name ?? null,
          brand_ar: brandObj?.name_ar ?? null,
          category: p.category_unique_id ?? null,
          identity_type: p.identity_type ?? 'packaged_product',
          quality: p.identity_quality ?? 'supported',
          variant_en: p.variant_or_flavor ?? null,
          model: p.model_number ?? null,
          size_value: p.each_size_value ?? null,
          size_unit: p.each_size_unit ?? null,
          pack_count: p.inner_pack_count ?? null,
          packaging: p.packaging_type ?? null,
          sale_unit_type: p.sale_unit_type ?? null,
          attributes: p.category_attributes ?? {}
        }
      })
    }

    const tempProducts = params.matchingManifest?.temporaryProducts || {}
    for (const tk of Object.keys(tempProducts).sort()) {
      const tg = tempProducts[tk] as any
      if (!tg) continue
      const tgCat = tg.wprCategory || tg.wprApprovedTaxonomyId || tg.approvedTaxonomyId || null
      const tgBrand = String(
        tg.brandEn || tg.brandNameEn || tg.brandName || tg.brand || ''
      ).trim().toLowerCase()
      const tgNameEn = String(tg.productNameEn || '').trim().toLowerCase()
      const isRelevant =
        referencedCandidateTempIds.has(tk) ||
        (tgCat && relevantTaxIds.has(String(tgCat))) ||
        (tgBrand && (relevantBrandNorms.has(tgBrand) || (tgBrand.length >= 3 && combinedCandidateText.includes(tgBrand)))) ||
        (tgNameEn.length >= 4 && combinedCandidateText.includes(tgNameEn))
      if (!isRelevant) continue

      const ref = `S:${tk}`
      if (exportedCatalogRefs.has(ref)) continue
      exportedCatalogRefs.add(ref)
      catalogEntries.push({
        ref,
        product: {
          staged_key: tk,
          canonical_ref: tg.wprCanonicalNewRef ?? tg.originalWprNewRef ?? null,
          source_new_ref: tg.originalWprNewRef ?? null,
          name_en: tg.productNameEn ?? null,
          name_ar: tg.productNameAr ?? null,
          brand_en: tg.brandEn ?? tg.brandNameEn ?? tg.brandName ?? tg.brand ?? null,
          brand_ar: tg.brandAr ?? tg.brandNameAr ?? null,
          category: tgCat,
          identity_type: tg.wprIdentityType ?? 'packaged_product',
          quality: tg.wprIdentityQuality ?? tg.wprProductQuality ?? 'provisional',
          variant_en: tg.variantOrFlavor ?? null,
          model: tg.modelNumber ?? null,
          size_value: tg.eachSizeValue ?? null,
          size_unit: tg.eachSizeUnit ?? null,
          pack_count: tg.innerPackCount ?? null,
          sale_unit_type: tg.saleUnitType ?? null,
          attributes: tg.wprAttributes ?? {}
        }
      })
    }

    // Build ready-same-page summaries for concise page context (minimal metadata only)
    const readyByLeafletPage = new Map<string, Array<{ source_offer_id: string; title_en: string | null; offer_price: number | null }>>()
    for (const rOffer of alreadyReadyOffers) {
      const key = `${rOffer.leafletId}:${rOffer.sourcePage}`
      const arr = readyByLeafletPage.get(key) || []
      arr.push({
        source_offer_id: rOffer.sourceOfferId,
        title_en: rOffer.titleEn ?? null,
        offer_price: rOffer.promoPrice ?? null
      })
      readyByLeafletPage.set(key, arr)
    }

    const worCandidates: WorInputCandidate[] = []
    const candidateRevisionsById: Record<string, string> = {}
    const candidateImagePathsById: Record<string, string[]> = {}
    const candidatePartIdsById: Record<string, string[]> = {}

    for (const offer of candidates) {
      const tr = triageAll.byOfferKey[offer.batchOfferKey]
      const prop = params.matchingManifest?.proposals?.[offer.batchOfferKey] ?? null
      const leaflet = leafletById.get(offer.leafletId)
      const sourceDocumentId = computeDocumentIdFromFingerprint(
        leaflet?.fileFingerprint || offer.leafletId,
        offer.sourceFileName
      )
      const sourceAnchor = String(
        (offer.canonical as any)?.source?.source_anchor ||
          generateDurableItemAnchor({
            brand: offer.brandEn || offer.brand || offer.brandAr || null,
            titleEn: offer.titleEn,
            titleAr: offer.titleAr,
            innerPackCount: offer.inner_pack_count,
            eachSizeValue: offer.each_size_value,
            eachSizeUnit: offer.each_size_unit,
            variantOrFlavor: offer.variantOrFlavor,
            bboxNorm: (offer as any).sourceBboxNorm ?? (offer.canonical as any)?.source?.bbox_norm ?? null,
            fallbackRawId: offer.sourceOfferId
          })
      )
      const pageNum = Number.isInteger(offer.sourcePage) && offer.sourcePage > 0 ? offer.sourcePage : 1

      const issues = Array.from(
        new Set(
          [
            ...(tr?.reasons || []),
            ...(tr?.blockingReasons || []),
            ...(tr?.reviewReasons || []),
            ...(offer.quarantineReasons || []),
            ...(offer.conflictCodes || []),
            ...(offer.blockingErrors || [])
          ]
            .map((s) => String(s || '').trim())
            .filter(Boolean)
        )
      )

      const parts = buildCandidateParts(offer)
      const images: WorInputImage[] = []
      const imgDigests: string[] = []
      const missingImages: string[] = []

      // Enforce full offer crop (never product-only crop)
      if (offer.offerCardCropPath && fs.existsSync(offer.offerCardCropPath)) {
        const cropBuf = fs.readFileSync(offer.offerCardCropPath)
        const ext = path.extname(offer.offerCardCropPath) || '.webp'
        const relCropPath = `evidence/crops/${safeFileSlug(offer.sourceOfferId || offer.batchOfferKey)}${ext}`
        const sha = addBinaryEntry(relCropPath, cropBuf)
        images.push({ path: relCropPath, kind: 'offer_crop' })
        imgDigests.push(`${relCropPath}:${sha}`)
      } else {
        missingImages.push('offer_crop')
      }

      // Deduplicate full source page images across candidates by disk path
      if (offer.originalPageImagePath && fs.existsSync(offer.originalPageImagePath)) {
        const normDiskPath = path.resolve(offer.originalPageImagePath)
        let pageEntry = dedupPagePathMap.get(normDiskPath)
        if (!pageEntry) {
          const pageBuf = fs.readFileSync(normDiskPath)
          const ext = path.extname(normDiskPath) || '.png'
          const relPagePath = `evidence/pages/${safeFileSlug(offer.leafletId)}_p${String(pageNum).padStart(3, '0')}${ext}`
          const sha = addBinaryEntry(relPagePath, pageBuf)
          pageEntry = { zipPath: relPagePath, sha }
          dedupPagePathMap.set(normDiskPath, pageEntry)
        }
        images.push({ path: pageEntry.zipPath, kind: 'page' })
        imgDigests.push(`${pageEntry.zipPath}:${pageEntry.sha}`)
      } else {
        missingImages.push('page')
      }

      const sanitizedCurrentOffer = sanitizeAbsolutePathsDeep(offer) as Record<string, any>
      const sanitizedResolution = prop ? (sanitizeAbsolutePathsDeep(prop) as Record<string, any>) : null
      const pageReadyList = readyByLeafletPage.get(`${offer.leafletId}:${pageNum}`) || []

      const revisionPayload = {
        id: offer.batchOfferKey,
        source_offer_id: offer.sourceOfferId,
        source_anchor: sourceAnchor,
        issues,
        current_offer: sanitizedCurrentOffer,
        resolution: sanitizedResolution,
        parts,
        imgDigests
      }
      const revisionSha = sha256Hex(serializePythonCompatibleJson(revisionPayload))

      candidateRevisionsById[offer.batchOfferKey] = revisionSha
      candidateImagePathsById[offer.batchOfferKey] = images.map((im) => im.path)
      candidatePartIdsById[offer.batchOfferKey] = parts.map((p) => p.id)

      worCandidates.push({
        id: offer.batchOfferKey,
        source_offer_id: offer.sourceOfferId,
        leaflet_id: offer.leafletId,
        source_document_id: sourceDocumentId,
        source_anchor: sourceAnchor,
        page_number: pageNum,
        revision_sha256: revisionSha,
        issues,
        current_offer: sanitizedCurrentOffer,
        resolution: sanitizedResolution,
        parts,
        images,
        context: {
          retailer: offer.supermarketName || null,
          supermarket_id: offer.supermarketId || null,
          offer_start_date: offer.offerStartDate || null,
          offer_end_date: offer.offerEndDate || null,
          location_scope: offer.locationScope || null,
          city_id: offer.cityId || null,
          region_id: offer.regionId || null,
          missing_images: missingImages,
          raw_source_card: (offer.canonical as any)?.reconciled_v3?.source_card ?? null,
          related_ready_on_page: pageReadyList.slice(0, 12)
        }
      })
    }

    const sanitizedCandidates = sanitizeAbsolutePathsDeep(worCandidates)
    const sanitizedCatalog = sanitizeAbsolutePathsDeep(catalogEntries)
    const candidatesBuf = serializePythonCompatibleJson(sanitizedCandidates)
    const catalogBuf = serializePythonCompatibleJson(sanitizedCatalog)
    const taxonomyBuf = serializePythonCompatibleJson(taxonomyEntries)

    fileShaMap['candidates.json'] = sha256Hex(candidatesBuf)
    fileShaMap['catalog.json'] = sha256Hex(catalogBuf)
    fileShaMap['taxonomy.json'] = sha256Hex(taxonomyBuf)

    const leafletMetaDigest = sha256Hex(
      serializePythonCompatibleJson(
        (params.batchManifest?.leaflets || []).map((l) => ({
          leafletId: l.leafletId,
          supermarketId: l.metadata?.supermarketId ?? null,
          offerStartDate: l.metadata?.offerStartDate ?? null,
          offerEndDate: l.metadata?.offerEndDate ?? null,
          locationScope: l.metadata?.locationScope ?? null,
          cityId: l.metadata?.cityId ?? null,
          regionId: l.metadata?.regionId ?? null,
          metadataVersion: l.metadata?.metadataVersion ?? null
        }))
      )
    )

    const stateSha256 = sha256Hex(
      serializePythonCompatibleJson({
        batchId: params.batchId,
        extractionSessionId,
        catalogEpochId: runtimeState.catalogEpochId,
        resetGeneration: runtimeState.resetGeneration,
        policyVersion: WOR_POLICY_VERSION,
        wprSessionDigest: wfState.wpr.sessionDigest,
        leafletMetaDigest,
        wprReconciledAt: wprSession?.reconciliation?.reconciledAt ?? null,
        candidatesSha: fileShaMap['candidates.json'],
        catalogSha: fileShaMap['catalog.json'],
        taxonomySha: fileShaMap['taxonomy.json']
      })
    )

    const snapshot: WorSnapshot = {
      extraction_session_id: extractionSessionId,
      catalog_epoch_id: runtimeState.catalogEpochId,
      reset_generation: runtimeState.resetGeneration,
      state_sha256: stateSha256,
      wpr_session_digest: wfState.wpr.sessionDigest,
      protocol_version: targetProtocol
    }

    const recoveryId =
      params.recoveryIdOverride ||
      `wor_${params.batchId}_${stateSha256.slice(0, 10)}`

    // Sort manifest.files deterministically
    const sortedFiles: Record<string, string> = {}
    for (const key of Object.keys(fileShaMap).sort()) {
      sortedFiles[key] = fileShaMap[key]
    }

    const manifest: WorInputManifest = {
      schema_version: targetInputSchemaVersion,
      protocol_version: targetProtocol,
      batch_id: params.batchId,
      recovery_id: recoveryId,
      snapshot,
      files: sortedFiles,
      enums: {
        price_basis: [...WOR_SUPPORTED_ENUMS.price_basis],
        sale_unit_type: [...WOR_SUPPORTED_ENUMS.sale_unit_type],
        promo_mechanic: [...WOR_SUPPORTED_ENUMS.promo_mechanic],
        measurement_unit: [...WOR_SUPPORTED_ENUMS.measurement_unit]
      }
    }

    const manifestBuf = serializePythonCompatibleJson(manifest)
    const zipEntries = [
      { name: 'manifest.json', data: manifestBuf },
      { name: 'candidates.json', data: candidatesBuf },
      { name: 'catalog.json', data: catalogBuf },
      { name: 'taxonomy.json', data: taxonomyBuf },
      ...candidateZipEntries.sort((a, b) => a.name.localeCompare(b.name))
    ]
    const zipBuf = buildZipBuffer(zipEntries)
    const inputArchiveSha256 = sha256Hex(zipBuf)
    const zipFileName = `wor_input_${safeFileSlug(params.batchId)}_${safeFileSlug(recoveryId)}.zip`
    const zipPath = params.saveToPath || path.join(worDir, zipFileName)
    fs.mkdirSync(path.dirname(zipPath), { recursive: true })
    fs.writeFileSync(zipPath, zipBuf)

    const exportRecord: WorExportRecord = {
      recoveryId,
      exportedAt: nowIso,
      zipFileName: path.basename(zipPath),
      zipPath,
      inputArchiveSha256,
      snapshot,
      inputSchemaVersion: targetInputSchemaVersion,
      protocolVersion: targetProtocol,
      wprSessionDigest: wfState.wpr.sessionDigest,
      candidateCount: worCandidates.length,
      excludedNonItemCount: confirmedNonItemOffers.length,
      candidateIds: worCandidates.map((c) => c.id),
      candidateRevisionsById,
      candidateImagePathsById,
      candidatePartIdsById,
      exportedCatalogRefs: Array.from(exportedCatalogRefs),
      status: 'exported'
    }

    // Persist export snapshot details alongside session metadata
    fs.writeFileSync(
      path.join(exportsDir, `${safeFileSlug(recoveryId)}.snapshot.json`),
      JSON.stringify({ exportRecord, candidates: worCandidates }, null, 2),
      'utf8'
    )

    const prevExports = (existingSession?.exports || []).map((ex) =>
      ex.recoveryId === recoveryId ? ex : { ...ex, status: 'superseded' as const }
    )
    const updatedExports = prevExports.some((ex) => ex.recoveryId === recoveryId)
      ? prevExports.map((ex) => (ex.recoveryId === recoveryId ? exportRecord : ex))
      : [...prevExports, exportRecord]

    const session: WorRecoverySessionState = {
      schemaVersion: 'wifran.offer_recovery.session/1.0',
      batchId: params.batchId,
      extractionSessionId,
      databaseContext: params.databaseContext,
      exports: updatedExports,
      imports: existingSession?.imports || [],
      activeRecoveryId: recoveryId,
      candidateSelectionCount: worCandidates.length,
      skippedNoCandidates: false,
      updatedAt: nowIso
    }
    this.saveSessionAtomic(params.batchDir, session)

    return {
      exported: true,
      skippedNoCandidates: false,
      message: `Exported ${worCandidates.length} recovery candidate(s) (${confirmedNonItemOffers.length} confirmed non-item exclusions omitted).`,
      exportRecord,
      session,
      manifest,
      candidates: worCandidates
    }
  }
}

export const sharedWorBatchExportService = new WorBatchExportService()

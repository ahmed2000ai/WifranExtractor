/**
 * Catalog Matching IPC Handlers
 * Milestone: WIFRAN-EXTRACTOR-CATALOG-MATCH-001
 *
 * Exposes IPC channels for:
 * - Preflight estimation (matching:estimate)
 * - Starting matching pipeline with progress (matching:start)
 * - Retrieving matching manifest (matching:getStatus)
 * - Operator review actions: approve, reject, merge, split (matching:saveDecision)
 * - Safe catalog publication (matching:publishApproved)
 */

import fs from 'fs'
import path from 'path'
import { ipcMain, BrowserWindow } from 'electron'
import { sharedBatchOrchestrationService } from '../batch/batchOrchestrationService'
import { CatalogMatchingOrchestrator } from '../batch/catalogMatchingOrchestrator'
import { sharedWprBatchExportService } from '../resolution/wprBatchExportService'
import { CatalogPublicationService } from '../db/catalogPublicationService'
import { getSupabaseAdminClient } from '../db/supabaseAdminClient'
import { createGuardedPgClient, getGuardedSupabaseClient, resolveDatabaseConfig, type DatabaseContext } from '../db/databaseEnvironmentResolver'
import { assessSchemaCompatibility } from '../db/schemaCompatibilityService'
import {
  computePublicationScopeDigest,
  sharedScopedPublicationAuthorizationStore
} from '../db/scopedPublicationAuthorization'
import {
  getPublicationOperationDetails,
  listPublicationHistory,
  previewUndoLastPublish,
  retryUndoStorageCleanup,
  undoLastPublish
} from '../db/publicationJournalAndUndoService'
import { createGuardedStorageAdapter } from '../storage/stagedStorageLifecycleService'
import { error as logError } from '../logging/logger'
import {
  OperatorDecisionStatus,
  MatchingProgressEvent,
  NonCatalogEligibilityCategory
} from '../../shared/types/catalogMatching'

export const sharedCatalogMatchingOrchestrator = new CatalogMatchingOrchestrator()
export const sharedCatalogPublicationService = new CatalogPublicationService()
const inFlightPublicationBatches = new Set<string>()

function buildProgressEmitter(sender: Electron.WebContents, batchId: string) {
  const win = BrowserWindow.fromWebContents(sender)
  return (statusText: string, percent: number, details?: MatchingProgressEvent) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('matching:progress', {
        ...(details || {}),
        batchId,
        statusText,
        percent
      })
    }
  }
}

export function registerCatalogMatchingIpcHandlers(): void {
  ipcMain.handle('matching:estimate', async (_event, batchId: string) => {
    try {
      const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(batchId)
      return sharedCatalogMatchingOrchestrator.generatePreflightEstimate(offers)
    } catch (err: any) {
      logError(`matching:estimate error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle(
    'matching:start',
    async (
      event,
      rawInput:
        | string
        | {
            batchId: string
            mode?: 'full' | 'resume'
            approvedByOperator?: boolean
            approvedMaxBudgetUsd?: number | null
            flexTimeoutMs?: number
            targetDatabaseContext?: DatabaseContext
          }
    ) => {
      const input =
        typeof rawInput === 'string'
          ? { batchId: rawInput, approvedByOperator: false, approvedMaxBudgetUsd: 0 }
          : rawInput

      const batchManifest = await sharedBatchOrchestrationService.loadBatchManifest(input.batchId).catch(() => null)
      const batchOverallCap =
        batchManifest?.approvedScope?.approvedMaxBudgetUsd && batchManifest.approvedScope.approvedMaxBudgetUsd > 0
          ? batchManifest.approvedScope.approvedMaxBudgetUsd
          : null
      const explicitCap =
        typeof input.approvedMaxBudgetUsd === 'number' &&
        Number.isFinite(input.approvedMaxBudgetUsd) &&
        input.approvedMaxBudgetUsd > 0
          ? input.approvedMaxBudgetUsd
          : null

      // Fixed $2.50 per-leaflet AI spending policy governs matching automatically without manual cap prompts.
      const effectiveOverallCapUsd = batchOverallCap ?? (input?.approvedByOperator ? explicitCap : null)

      const onProgress = buildProgressEmitter(event.sender, input.batchId)
      const databaseContext: DatabaseContext =
        process.env.WIFRAN_DEV_UAT_HARNESS === '1'
          ? 'DEVELOPMENT_TEST'
          : (input.targetDatabaseContext || batchManifest?.approvedScope?.targetDatabaseContext || 'PRODUCTION_UI')

      try {
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const supabase =
          databaseContext === 'DEVELOPMENT_TEST'
            ? getGuardedSupabaseClient('DEVELOPMENT_TEST')
            : getSupabaseAdminClient()

        return await sharedCatalogMatchingOrchestrator.executeMatchingRun({
          batchId: input.batchId,
          offers,
          supabase,
          databaseContext,
          mode: input.mode || 'full',
          approvedMaxBudgetUsd: effectiveOverallCapUsd,
          flexTimeoutMs: input.flexTimeoutMs,
          progressCallback: onProgress
        })
      } catch (err: any) {
        logError(`matching:start error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'matching:refreshDeterministic',
    async (
      _event,
      input:
        | string
        | {
            batchId: string
            targetDatabaseContext?: DatabaseContext
          }
    ) => {
      const normalized = typeof input === 'string' ? { batchId: input } : input
      const existingManifest = sharedCatalogMatchingOrchestrator.loadManifest(normalized.batchId)
      const batchManifest = await sharedBatchOrchestrationService.loadBatchManifest(normalized.batchId).catch(() => null)
      const databaseContext: DatabaseContext =
        process.env.WIFRAN_DEV_UAT_HARNESS === '1'
          ? 'DEVELOPMENT_TEST'
          : (normalized.targetDatabaseContext ||
              existingManifest?.matchingDatabaseContext ||
              batchManifest?.approvedScope?.targetDatabaseContext ||
              'PRODUCTION_UI')
      try {
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(normalized.batchId)
        const supabase =
          databaseContext === 'DEVELOPMENT_TEST'
            ? getGuardedSupabaseClient('DEVELOPMENT_TEST')
            : getSupabaseAdminClient()
        return await sharedCatalogMatchingOrchestrator.refreshDeterministicOnly({
          batchId: normalized.batchId,
          offers,
          supabase,
          databaseContext
        })
      } catch (err: any) {
        logError(`matching:refreshDeterministic error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle('matching:pause', async (_event, batchId: string) => {
    try {
      return sharedCatalogMatchingOrchestrator.requestPause(batchId)
    } catch (err: any) {
      logError(`matching:pause error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle('matching:cancel', async (_event, batchId: string) => {
    try {
      return sharedCatalogMatchingOrchestrator.requestCancel(batchId)
    } catch (err: any) {
      logError(`matching:cancel error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle('matching:getRetryFailedSummary', async (_event, batchId: string) => {
    try {
      return sharedCatalogMatchingOrchestrator.getRetryFailedPreflightSummary(batchId)
    } catch (err: any) {
      logError(`matching:getRetryFailedSummary error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle(
    'matching:retryFailedOnly',
    async (
      event,
      input: {
        batchId: string
        approvedByOperator?: boolean
        approvedMaxBudgetUsd?: number | null
        targetRequestKeys?: string[]
        flexTimeoutMs?: number
        targetDatabaseContext?: DatabaseContext
      }
    ) => {
      const onProgress = buildProgressEmitter(event.sender, input.batchId)
      const existingManifest = sharedCatalogMatchingOrchestrator.loadManifest(input.batchId)
      const batchManifest = await sharedBatchOrchestrationService.loadBatchManifest(input.batchId).catch(() => null)
      const batchOverallCap =
        batchManifest?.approvedScope?.approvedMaxBudgetUsd && batchManifest.approvedScope.approvedMaxBudgetUsd > 0
          ? batchManifest.approvedScope.approvedMaxBudgetUsd
          : null
      const explicitCap =
        typeof input.approvedMaxBudgetUsd === 'number' &&
        Number.isFinite(input.approvedMaxBudgetUsd) &&
        input.approvedMaxBudgetUsd > 0
          ? input.approvedMaxBudgetUsd
          : null
      const effectiveCap = batchOverallCap ?? (input.approvedByOperator ? explicitCap : null)
      const effectiveApproved = Boolean(input.approvedByOperator)
      const databaseContext: DatabaseContext =
        process.env.WIFRAN_DEV_UAT_HARNESS === '1'
          ? 'DEVELOPMENT_TEST'
          : (input.targetDatabaseContext ||
              existingManifest?.matchingDatabaseContext ||
              batchManifest?.approvedScope?.targetDatabaseContext ||
              'PRODUCTION_UI')
      try {
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const supabase =
          databaseContext === 'DEVELOPMENT_TEST'
            ? getGuardedSupabaseClient('DEVELOPMENT_TEST')
            : getSupabaseAdminClient()
        return await sharedCatalogMatchingOrchestrator.retryFailedOnly({
          batchId: input.batchId,
          offers,
          supabase,
          databaseContext,
          approvedByOperator: effectiveApproved,
          approvedMaxBudgetUsd: effectiveCap ?? 0,
          targetRequestKeys: input.targetRequestKeys,
          flexTimeoutMs: input.flexTimeoutMs,
          progressCallback: onProgress
        })
      } catch (err: any) {
        logError(`matching:retryFailedOnly error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle('matching:getStatus', async (_event, batchId: string) => {
    try {
      const manifest = sharedCatalogMatchingOrchestrator.loadEffectiveManifestForRead(batchId)
      if (!manifest) return null
      try {
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(batchId)
        return sharedCatalogMatchingOrchestrator.revalidateSavedManifestProposals(manifest, offers)
      } catch {
        return manifest
      }
    } catch (err: any) {
      logError(`matching:getStatus error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle(
    'matching:saveDecision',
    async (
      _event,
      input: {
        batchId: string
        batchOfferKey?: string
        temporaryId?: string
        decision: OperatorDecisionStatus
        linkedPermanentProductId?: string
        operatorNotes?: string
        targetType?: 'catalog' | 'non_catalog'
        nonCatalogCategory?: NonCatalogEligibilityCategory | null
      }
    ) => {
      try {
        return sharedCatalogMatchingOrchestrator.applyOperatorDecision(input)
      } catch (err: any) {
        logError(`matching:saveDecision error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'matching:saveConsumerImageApproval',
    async (
      _event,
      input: {
        batchId: string
        batchOfferKey: string
        decision: 'approve_generated_crop' | 'reuse_existing_catalog_image' | 'reject'
        productThumbCropPath?: string | null
        existingCatalogImageUrl?: string | null
        imageSubjectScope?: string | null
        boundProductKey?: string | null
        boundProductLabel?: string | null
        rightsBasis?: string | null
        verifiedBy?: string | null
      }
    ) => {
      try {
        const manifest = sharedCatalogMatchingOrchestrator.applyConsumerProductImageDecision(input)
        // Also persist consumerProductImagePath / rightsBasis on staged draft item for downstream direct-draft callers
        await sharedBatchOrchestrationService.syncConsumerImageApprovalToStagedDraft({
          batchId: input.batchId,
          batchOfferKey: input.batchOfferKey,
          approval: manifest.consumerImageApprovals?.[input.batchOfferKey] ?? null
        })
        return manifest
      } catch (err: any) {
        logError(`matching:saveConsumerImageApproval error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'matching:publishApproved',
    async (
      event,
      input: {
        batchId: string
        operatorId: string
        targetContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
        operatorAuthorizedDevPublish?: boolean
        operatorAuthorizedProductionPublish?: boolean
        allowExpiredForDevTest?: boolean
        preflightOnly?: boolean
        confirmationToken?: string
        selectedOfferKeys?: string[]
        idempotencyKey?: string
        approvedUpdateSourceIds?: string[]
        approveAllUpdates?: boolean
        enforceUpdateApproval?: boolean
        overrideConflictSourceIds?: string[]
        pgClient?: any
        storageAdapter?: any
        allowIsolatedTestDb?: boolean
      }
    ) => {
      if (inFlightPublicationBatches.has(input.batchId)) {
        throw new Error(
          `PUBLICATION_ALREADY_IN_PROGRESS: A publication or preflight operation is already running for batch "${input.batchId}". Wait for it to finish.`
        )
      }
      inFlightPublicationBatches.add(input.batchId)
      try {
        const rawManifest = sharedCatalogMatchingOrchestrator.loadEffectiveManifestForRead(input.batchId)
        if (!rawManifest) {
          throw new Error(`Matching manifest not found for batch ${input.batchId}`)
        }
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const manifest =
          sharedCatalogMatchingOrchestrator.revalidateSavedManifestProposals(rawManifest, offers) || rawManifest
        const targetContext =
          process.env.WIFRAN_DEV_UAT_HARNESS === '1'
            ? 'DEVELOPMENT_TEST'
            : (input.targetContext === 'DEVELOPMENT_TEST' ? 'DEVELOPMENT_TEST' : 'PRODUCTION_UI')

        const referenceDateIso =
          targetContext === 'DEVELOPMENT_TEST' && input.allowExpiredForDevTest
            ? null
            : new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })

        let storageBucketChecker: ((bucket: string) => Promise<boolean>) | undefined = input.storageAdapter?.bucketExists
        if (!storageBucketChecker && !input.pgClient) {
          try {
            const guardedStorage = createGuardedStorageAdapter(targetContext)
            storageBucketChecker = guardedStorage.bucketExists
          } catch {
            storageBucketChecker = undefined
          }
        }

        const ipcBatchDir = path.join(sharedBatchOrchestrationService.getBatchesBaseDir(), input.batchId)
        const wprSession = fs.existsSync(ipcBatchDir)
          ? sharedWprBatchExportService.loadSession(ipcBatchDir)
          : null
        if (wprSession && !input.preflightOnly) {
          if (
            !wprSession.completenessGate.canContinueToPublication ||
            wprSession.completenessGate.idSetCoverageVerified === false
          ) {
            throw new Error(
              `WPR_COMPLETENESS_GATE_BLOCKED: Cannot publish while resolution batches or offers remain outstanding (${wprSession.completenessGate.blockingReasons.join(', ')}).`
            )
          }
        }
        if (
          (wprSession?.isolatedOfflineTestOnly || (manifest as any)?.wprIsolatedOfflineTestOnly) &&
          (targetContext === 'PRODUCTION_UI' || !input.allowIsolatedTestDb)
        ) {
          throw new Error(
            `WPR_OFFLINE_TEST_PUBLISH_BLOCKED: Isolated offline test resolution session cannot enter ${targetContext} publication.`
          )
        }
        const ipcAttemptJournalPath = fs.existsSync(ipcBatchDir)
          ? path.join(ipcBatchDir, 'publication-attempt-journal.json')
          : null

        // Read-only preflight inspection: never mutates DB, storage, or journal,
        // and never requires or grants write authorization simply to inspect readiness.
        const preflight = await sharedCatalogPublicationService.assessPublicationPreflight({
          manifest,
          offers,
          context: targetContext,
          referenceDateIso,
          enforceMetadataVerification: true,
          pgClient: input.pgClient,
          allowIsolatedTestDb: input.allowIsolatedTestDb,
          bucketChecker: storageBucketChecker,
          runDatabaseReconciliation: true,
          readOnlyInspection: true,
          selectedOfferKeys: input.selectedOfferKeys,
          approvedUpdateSourceIds: input.approvedUpdateSourceIds,
          overrideConflictSourceIds: input.overrideConflictSourceIds,
          attemptJournalPath: ipcAttemptJournalPath
        })

        let targetProjectRef = String((preflight.schemaReport as any)?.projectRef || '')
        if (!targetProjectRef) {
          try {
            targetProjectRef = resolveDatabaseConfig(targetContext).projectRef
          } catch {
            targetProjectRef = input.allowIsolatedTestDb ? 'isolated_local_pg' : 'unconfigured'
          }
        }

        const freshScopeDigest = computePublicationScopeDigest({
          batchId: input.batchId,
          targetContext,
          projectRef: targetProjectRef,
          preflight,
          selectedOfferKeys: input.selectedOfferKeys ?? null,
          approvedUpdateSourceIds: input.approvedUpdateSourceIds ?? null,
          overrideConflictSourceIds: input.overrideConflictSourceIds ?? null,
          allowExpiredForDevTest: Boolean(input.allowExpiredForDevTest)
        })

        if (input.preflightOnly || !preflight.ready) {
          const issued = preflight.ready
            ? sharedScopedPublicationAuthorizationStore.issue({
                batchId: input.batchId,
                targetContext,
                projectRef: targetProjectRef,
                scopeDigest: freshScopeDigest
              })
            : null
          return {
            success: preflight.ready,
            preflightOnly: Boolean(input.preflightOnly),
            preflight,
            targetProjectRef,
            confirmationToken: issued?.token ?? null,
            scopeDigest: issued?.scopeDigest ?? null,
            message: preflight.ready
              ? 'Publication preflight passed cleanly (read-only).'
              : 'Publication preflight checks failed.'
          }
        }

        // Actual execution stage requires explicit authorization for this target & confirmed scope
        if (targetContext === 'DEVELOPMENT_TEST' && input.operatorAuthorizedDevPublish !== true) {
          throw new Error(
            'DEVELOPMENT_PUBLISH_AUTHORIZATION_REQUIRED: Writing to DEVELOPMENT_TEST requires explicit Confirm & Publish authorization.'
          )
        }
        if (
          targetContext === 'PRODUCTION_UI' &&
          input.operatorAuthorizedProductionPublish !== true &&
          process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED !== '1'
        ) {
          throw new Error(
            'PRODUCTION_PUBLICATION_BLOCKED: Production publication requires explicit Confirm & Publish authorization.'
          )
        }

        if (
          input.confirmationToken !== undefined ||
          (targetContext === 'PRODUCTION_UI' && process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED !== '1')
        ) {
          sharedScopedPublicationAuthorizationStore.consumeAndValidate({
            token: input.confirmationToken,
            batchId: input.batchId,
            targetContext,
            freshProjectRef: targetProjectRef,
            freshScopeDigest
          })
        }

        const result = await sharedCatalogPublicationService.publishApprovedCatalogBatch({
          manifest,
          offers,
          context: targetContext,
          operatorId: input.operatorId || 'operator',
          referenceDateIso,
          enforceMetadataVerification: true,
          pgClient: input.pgClient,
          storageAdapter: input.storageAdapter,
          allowIsolatedTestDb: input.allowIsolatedTestDb,
          operatorAuthorizedProductionPublish: input.operatorAuthorizedProductionPublish,
          idempotencyKey: input.idempotencyKey,
          approvedUpdateSourceIds: input.approvedUpdateSourceIds,
          approveAllUpdates: input.approveAllUpdates,
          enforceUpdateApproval: input.enforceUpdateApproval,
          overrideConflictSourceIds: input.overrideConflictSourceIds,
          selectedOfferKeys: input.selectedOfferKeys,
          precomputedPreflight: preflight,
          attemptJournalPath: ipcAttemptJournalPath,
          onProgress: (pubProgress) => {
            try {
              const win = BrowserWindow.fromWebContents(event.sender)
              if (win && !win.isDestroyed()) {
                win.webContents.send('matching:publicationProgress', pubProgress)
              }
            } catch {
              // ignore progress send failures in non-window tests
            }
          }
        })

        if (
          result.success &&
          result.publishOperationId &&
          ((result.publishedBatchOfferKeys?.length || 0) > 0 ||
            (result.alreadyPublishedBatchOfferKeys?.length || 0) > 0)
        ) {
          await sharedBatchOrchestrationService.recordSelectivePublicationOutcome({
            batchId: input.batchId,
            databaseContext: targetContext,
            publishOperationId: result.publishOperationId,
            publishedBatchOfferKeys: result.publishedBatchOfferKeys || [],
            deferredBatchOfferKeys: result.deferredBatchOfferKeys || [],
            alreadyPublishedBatchOfferKeys: result.alreadyPublishedBatchOfferKeys || [],
            insertedOffersCount: result.insertedOffersCount || 0,
            updatedOffersCount: result.updatedOffersCount || 0,
            sourceOfferIdByKey: result.sourceOfferIdByKey,
            publishedOfferIdByKey: result.publishedOfferIdByKey,
            productIdByKey: result.productIdByKey,
            resetGeneration: result.resetGeneration ?? null,
            catalogEpochId: result.catalogEpochId ?? null
          })
        }

        return {
          success: true,
          targetProjectRef,
          preflight,
          result
        }
      } catch (err: any) {
        logError(`matching:publishApproved error: ${err.message}`)
        throw err
      } finally {
        inFlightPublicationBatches.delete(input.batchId)
      }
    }
  )

  ipcMain.handle(
    'matching:cancelPublishConfirmation',
    async (_event, input: { confirmationToken?: string | null }) => {
      return {
        invalidated: sharedScopedPublicationAuthorizationStore.invalidate(input?.confirmationToken)
      }
    }
  )

  const withGuardedClient = async <T>(
    context: DatabaseContext | undefined,
    fn: (client: ReturnType<typeof createGuardedPgClient>, resolvedContext: DatabaseContext) => Promise<T>
  ): Promise<T> => {
    const resolvedContext: DatabaseContext =
      process.env.WIFRAN_DEV_UAT_HARNESS === '1'
        ? 'DEVELOPMENT_TEST'
        : (context === 'DEVELOPMENT_TEST' ? 'DEVELOPMENT_TEST' : 'PRODUCTION_UI')
    const client = createGuardedPgClient(resolvedContext)
    await client.connect()
    try {
      return await fn(client, resolvedContext)
    } finally {
      await client.end().catch(() => {})
    }
  }

  ipcMain.handle(
    'matching:getPublicationHistory',
    async (
      _event,
      input?: {
        context?: DatabaseContext
        limit?: number
        statusFilter?: string | null
        batchIdFilter?: string | null
      }
    ) => {
      try {
        return await withGuardedClient(input?.context, async (client) => {
          return await listPublicationHistory({
            client,
            limit: input?.limit,
            statusFilter: input?.statusFilter,
            batchIdFilter: input?.batchIdFilter
          })
        })
      } catch (err: any) {
        logError(`matching:getPublicationHistory error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'matching:getPublicationOperationDetails',
    async (
      _event,
      input: { context?: DatabaseContext; publishOperationId: string }
    ) => {
      try {
        return await withGuardedClient(input?.context, async (client) => {
          return await getPublicationOperationDetails({
            client,
            publishOperationId: input.publishOperationId
          })
        })
      } catch (err: any) {
        logError(`matching:getPublicationOperationDetails error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'matching:previewUndoLastPublish',
    async (
      _event,
      input?: { context?: DatabaseContext; publishOperationId?: string | null }
    ) => {
      try {
        return await withGuardedClient(input?.context, async (client) => {
          return await previewUndoLastPublish({
            client,
            publishOperationId: input?.publishOperationId
          })
        })
      } catch (err: any) {
        logError(`matching:previewUndoLastPublish error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'matching:undoLastPublish',
    async (
      _event,
      input: {
        context?: DatabaseContext
        operatorId: string
        reason: string
        publishOperationId?: string | null
        operatorAuthorizedProductionPublish?: boolean
      }
    ) => {
      try {
        const resolvedContext: DatabaseContext =
          process.env.WIFRAN_DEV_UAT_HARNESS === '1'
            ? 'DEVELOPMENT_TEST'
            : (input?.context === 'DEVELOPMENT_TEST' ? 'DEVELOPMENT_TEST' : 'PRODUCTION_UI')
        if (resolvedContext === 'PRODUCTION_UI') {
          const isAuthorized =
            input.operatorAuthorizedProductionPublish === true ||
            process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED === '1'
          if (!isAuthorized) {
            throw new Error(
              'PRODUCTION_UNDO_BLOCKED: Rolling back PRODUCTION_UI requires explicit production owner authorization.'
            )
          }
          const schemaReport = await assessSchemaCompatibility({ context: 'PRODUCTION_UI' })
          if (!schemaReport.compatible) {
            throw new Error(
              `PRODUCTION_UNDO_BLOCKED: Schema parity check failed (${schemaReport.blockingReasons.join(' | ')}).`
            )
          }
        }
        return await withGuardedClient(resolvedContext, async (client) => {
          const undoRes = await undoLastPublish({
            client,
            operatorId: input.operatorId || 'operator',
            reason: input.reason || 'Operator undo last publish',
            publishOperationId: input.publishOperationId,
            storageAdapter: createGuardedStorageAdapter(resolvedContext)
          })
          if (undoRes.success && undoRes.targetOperationId) {
            const opRow = await client.query<{ batch_id: string | null }>(
              `SELECT batch_id FROM public.publication_operations WHERE publish_operation_id = $1 LIMIT 1`,
              [undoRes.targetOperationId]
            )
            const targetBatchId = opRow.rows[0]?.batch_id
            if (targetBatchId) {
              await sharedBatchOrchestrationService.reconcileUndoPublicationOutcome({
                batchId: targetBatchId,
                publishOperationId: undoRes.targetOperationId
              })
            }
          }
          return undoRes
        })
      } catch (err: any) {
        logError(`matching:undoLastPublish error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'matching:retryUndoStorageCleanup',
    async (
      _event,
      input: {
        context?: DatabaseContext
        publishOperationId: string
        operatorAuthorizedProductionPublish?: boolean
      }
    ) => {
      try {
        const resolvedContext: DatabaseContext =
          process.env.WIFRAN_DEV_UAT_HARNESS === '1'
            ? 'DEVELOPMENT_TEST'
            : (input?.context === 'DEVELOPMENT_TEST' ? 'DEVELOPMENT_TEST' : 'PRODUCTION_UI')
        if (resolvedContext === 'PRODUCTION_UI') {
          const isAuthorized =
            input.operatorAuthorizedProductionPublish === true ||
            process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED === '1'
          if (!isAuthorized) {
            throw new Error(
              'PRODUCTION_STORAGE_CLEANUP_BLOCKED: Production storage cleanup retry requires explicit owner authorization.'
            )
          }
        }
        return await withGuardedClient(resolvedContext, async (client) => {
          return await retryUndoStorageCleanup({
            client,
            publishOperationId: input.publishOperationId,
            storageAdapter: createGuardedStorageAdapter(resolvedContext)
          })
        })
      } catch (err: any) {
        logError(`matching:retryUndoStorageCleanup error: ${err.message}`)
        throw err
      }
    }
  )
}


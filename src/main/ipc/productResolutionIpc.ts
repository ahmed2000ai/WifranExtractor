import fs from 'node:fs'
import path from 'node:path'
import { dialog, ipcMain } from 'electron'
import { sharedBatchOrchestrationService } from '../batch/batchOrchestrationService'
import {
  createGuardedPgClient,
  type DatabaseContext
} from '../db/databaseEnvironmentResolver'
import type { SqlQueryable } from '../db/schemaCompatibilityService'
import { error as logError, info as logInfo } from '../logging/logger'
import {
  loadActiveCatalogSnapshotFromDb,
  sharedWprBatchExportService,
  type WprCatalogSnapshotData
} from '../resolution/wprBatchExportService'
import { sharedWprReconciliationService } from '../resolution/wprReconciliationService'
import {
  evaluateBatchEpochStaleness,
  loadSystemRuntimeState,
  resetStaleOfferPublicationStates
} from '../resolution/wprSessionEpochGuard'
import { VerifiedMatchCacheService } from '../db/verifiedMatchCacheService'
import { CatalogMatchingOrchestrator } from '../batch/catalogMatchingOrchestrator'
import { sharedWorBatchExportService } from '../resolution/worBatchExportService'
import { sharedWorRecoveryImportService } from '../resolution/worRecoveryImportService'

function resolveTargetDbContext(explicit?: DatabaseContext): DatabaseContext {
  if (process.env.WIFRAN_DEV_UAT_HARNESS === '1') return 'DEVELOPMENT_TEST'
  return explicit === 'DEVELOPMENT_TEST' ? 'DEVELOPMENT_TEST' : 'PRODUCTION_UI'
}

async function withOptionalDbClient<T>(
  context: DatabaseContext,
  opts: { allowOfflineFallback?: boolean },
  fn: (client: SqlQueryable | null) => Promise<T>
): Promise<T> {
  let pg: ReturnType<typeof createGuardedPgClient> | null = null
  try {
    pg = createGuardedPgClient(context)
    await pg.connect()
    return await fn(pg)
  } catch (err: any) {
    if (
      opts.allowOfflineFallback === true &&
      process.env.WIFRAN_OFFLINE_UAT === '1' &&
      context === 'DEVELOPMENT_TEST'
    ) {
      logInfo(
        `WPR explicit isolated offline test mode active (${err?.message || err}); using isolated empty/synthetic catalog.`
      )
      return await fn(null)
    }
    throw new Error(
      `WPR_LIVE_CATALOG_REQUIRED: Live ${context} database connection failed (${err?.message || err}). Refusing to substitute an empty catalog.`
    )
  } finally {
    if (pg) {
      await pg.end().catch(() => {})
    }
  }
}

export function registerProductResolutionIpcHandlers(): void {
  ipcMain.handle('wpr:getSession', async (_event, batchId: string) => {
    try {
      const batchDir = sharedBatchOrchestrationService.getBatchDir(batchId)
      return sharedWprBatchExportService.loadSession(batchDir)
    } catch (err: any) {
      logError(`wpr:getSession error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle(
    'wpr:exportBatches',
    async (
      _event,
      input: {
        batchId: string
        regenerate?: boolean
        supplemental?: boolean
        excludeAlreadyPublished?: boolean
        databaseContext?: DatabaseContext
        allowOfflineEmptyCatalog?: boolean
      }
    ) => {
      try {
        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const batchManifest = await sharedBatchOrchestrationService.loadBatchManifest(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const allowOfflineFallback =
          input.allowOfflineEmptyCatalog === true &&
          process.env.WIFRAN_OFFLINE_UAT === '1' &&
          ctx === 'DEVELOPMENT_TEST'

        return await withOptionalDbClient(ctx, { allowOfflineFallback }, async (client) => {
          const catalogSnapshot: WprCatalogSnapshotData = client
            ? await loadActiveCatalogSnapshotFromDb(client)
            : { brands: [], products: [] }

          return await sharedWprBatchExportService.exportResolutionBatches({
            batchId: input.batchId,
            batchDir,
            batchManifest,
            offers,
            databaseContext: ctx,
            catalogSnapshot,
            regenerate: Boolean(input.regenerate),
            supplemental: Boolean(input.supplemental),
            excludeAlreadyPublished: input.excludeAlreadyPublished ?? true,
            allowOfflineEmptyCatalog: Boolean(input.allowOfflineEmptyCatalog && !client),
            pgClient: client
          })
        })
      } catch (err: any) {
        logError(`wpr:exportBatches error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wpr:downloadBatchZip',
    async (_event, input: { batchId: string; resBatchId: string }) => {
      try {
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const session = sharedWprBatchExportService.loadSession(batchDir)
        if (!session) throw new Error(`No WPR session found for batch ${input.batchId}`)
        const target = session.batches.find((b) => b.resBatchId === input.resBatchId && b.status !== 'superseded')
        if (!target || !fs.existsSync(target.zipPath)) {
          throw new Error(`Resolution ZIP archive not found for ${input.resBatchId}`)
        }

        const result = await dialog.showSaveDialog({
          title: `Save Resolution Batch ZIP (${target.resBatchId})`,
          defaultPath: target.zipFileName,
          filters: [{ name: 'ZIP Archives', extensions: ['zip'] }]
        })
        if (result.canceled || !result.filePath) {
          return { canceled: true, savedPath: null }
        }
        fs.copyFileSync(target.zipPath, result.filePath)
        return {
          canceled: false,
          savedPath: result.filePath,
          sha256: target.inputArchiveSha256
        }
      } catch (err: any) {
        logError(`wpr:downloadBatchZip error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wpr:downloadAllZips',
    async (_event, input: { batchId: string }) => {
      try {
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const session = sharedWprBatchExportService.loadSession(batchDir)
        if (!session) throw new Error(`No WPR session found for batch ${input.batchId}`)
        const activeBatches = session.batches.filter((b) => b.status !== 'superseded')
        if (activeBatches.length === 0) throw new Error('No active resolution ZIPs to download.')

        const dirPick = await dialog.showOpenDialog({
          title: 'Select Destination Folder for Resolution Batch ZIPs',
          properties: ['openDirectory', 'createDirectory']
        })
        if (dirPick.canceled || dirPick.filePaths.length === 0) {
          return { canceled: true, savedPaths: [] as string[] }
        }
        const destDir = dirPick.filePaths[0]
        const savedPaths: string[] = []
        for (const b of activeBatches) {
          if (!fs.existsSync(b.zipPath)) {
            throw new Error(`Missing persisted ZIP file: ${b.zipPath}`)
          }
          const destPath = path.join(destDir, b.zipFileName)
          fs.copyFileSync(b.zipPath, destPath)
          savedPaths.push(destPath)
        }
        return { canceled: false, savedPaths }
      } catch (err: any) {
        logError(`wpr:downloadAllZips error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wpr:importJsonFiles',
    async (
      _event,
      input: {
        batchId: string
        files: Array<{ fileName: string; rawJsonText: string }>
        allowConflictReplacement?: boolean
        databaseContext?: DatabaseContext
      }
    ) => {
      try {
        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const existingSession = sharedWprBatchExportService.loadSession(batchDir)
        const allowOfflineFallback =
          Boolean(existingSession?.isolatedOfflineTestOnly) &&
          process.env.WIFRAN_OFFLINE_UAT === '1' &&
          ctx === 'DEVELOPMENT_TEST'

        return await withOptionalDbClient(ctx, { allowOfflineFallback }, async (client) => {
          const catalogSnapshot = client ? await loadActiveCatalogSnapshotFromDb(client) : null
          const results: Array<{
            fileName: string
            outcome: 'accepted' | 'idempotent_replay' | 'rejected'
            resBatchId: string | null
            errors: string[]
            warnings: string[]
          }> = []

          for (const f of input.files || []) {
            const res = await sharedWprReconciliationService.importResolutionJson({
              batchDir,
              rawJsonText: f.rawJsonText,
              fileName: f.fileName,
              offers,
              catalogSnapshot,
              pgClient: client,
              allowConflictReplacement: Boolean(input.allowConflictReplacement)
            })
            results.push({
              fileName: f.fileName,
              outcome: res.outcome,
              resBatchId: res.resBatchId,
              errors: res.errors,
              warnings: res.warnings
            })
          }

          return {
            results,
            session: sharedWprBatchExportService.loadSession(batchDir)
          }
        })
      } catch (err: any) {
        logError(`wpr:importJsonFiles error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wpr:selectAndImportJsonFiles',
    async (
      _event,
      input: {
        batchId: string
        allowConflictReplacement?: boolean
        databaseContext?: DatabaseContext
      }
    ) => {
      try {
        const picked = await dialog.showOpenDialog({
          title: 'Select Consolidated Product Resolver v2.0 Output JSON Files',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'JSON Files', extensions: ['json'] }]
        })
        if (picked.canceled || picked.filePaths.length === 0) {
          return { canceled: true, results: [], session: null }
        }
        const files = picked.filePaths.map((p) => ({
          fileName: path.basename(p),
          rawJsonText: fs.readFileSync(p, 'utf8')
        }))

        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const existingSession = sharedWprBatchExportService.loadSession(batchDir)
        const allowOfflineFallback =
          Boolean(existingSession?.isolatedOfflineTestOnly) &&
          process.env.WIFRAN_OFFLINE_UAT === '1' &&
          ctx === 'DEVELOPMENT_TEST'

        return await withOptionalDbClient(ctx, { allowOfflineFallback }, async (client) => {
          const catalogSnapshot = client ? await loadActiveCatalogSnapshotFromDb(client) : null
          const results: Array<{
            fileName: string
            outcome: 'accepted' | 'idempotent_replay' | 'rejected'
            resBatchId: string | null
            errors: string[]
            warnings: string[]
          }> = []

          for (const f of files) {
            const res = await sharedWprReconciliationService.importResolutionJson({
              batchDir,
              rawJsonText: f.rawJsonText,
              fileName: f.fileName,
              offers,
              catalogSnapshot,
              pgClient: client,
              allowConflictReplacement: Boolean(input.allowConflictReplacement)
            })
            results.push({
              fileName: f.fileName,
              outcome: res.outcome,
              resBatchId: res.resBatchId,
              errors: res.errors,
              warnings: res.warnings
            })
          }

          return {
            canceled: false,
            results,
            session: sharedWprBatchExportService.loadSession(batchDir)
          }
        })
      } catch (err: any) {
        logError(`wpr:selectAndImportJsonFiles error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wpr:checkAndInvalidateStaleEpoch',
    async (_event, input: { batchId: string; databaseContext?: DatabaseContext; invalidateStalePublishedState?: boolean }) => {
      try {
        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const session = sharedWprBatchExportService.loadSession(batchDir)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        return await withOptionalDbClient(ctx, { allowOfflineFallback: false }, async (client) => {
          const liveState = await loadSystemRuntimeState(client)
          const report = evaluateBatchEpochStaleness({ liveState, session, offers })
          let clearedOfferKeys: string[] = []
          if (input.invalidateStalePublishedState && report.anyStalePublishedState) {
            const res = resetStaleOfferPublicationStates(offers, liveState)
            clearedOfferKeys = res.clearedOfferKeys
            if (clearedOfferKeys.length > 0 && typeof (sharedBatchOrchestrationService as any).saveUpdatedOffers === 'function') {
              await (sharedBatchOrchestrationService as any).saveUpdatedOffers(input.batchId, res.updatedOffers)
            }
          }
          if (session && report.sessionStale) {
            session.staleEpochReason = report.sessionStaleReason
            sharedWprBatchExportService.saveSessionAtomic(batchDir, session)
          }
          const cache = new VerifiedMatchCacheService(
            undefined,
            ctx === 'PRODUCTION_UI' ? 'production' : 'development'
          )
          const cacheSync = cache.syncWithSystemRuntimeEpoch(liveState)
          return {
            ...report,
            clearedOfferKeys,
            cacheInvalidated: cacheSync.invalidated,
            cacheClearedCount: cacheSync.clearedCount
          }
        })
      } catch (err: any) {
        logError(`wpr:checkAndInvalidateStaleEpoch error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wpr:reconcile',
    async (_event, input: { batchId: string; databaseContext?: DatabaseContext }) => {
      try {
        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const existingSession = sharedWprBatchExportService.loadSession(batchDir)
        const allowOfflineFallback =
          Boolean(existingSession?.isolatedOfflineTestOnly) &&
          process.env.WIFRAN_OFFLINE_UAT === '1' &&
          ctx === 'DEVELOPMENT_TEST'

        return await withOptionalDbClient(ctx, { allowOfflineFallback }, async (client) => {
          return await sharedWprReconciliationService.reconcileSessionBatches({
            batchDir,
            offers,
            pgClient: client
          })
        })
      } catch (err: any) {
        logError(`wpr:reconcile error: ${err.message}`)
        throw err
      }
    }
  )

  // =========================================================================
  // WOR v1.0 (Wifran Offer Recovery) IPC Handlers
  // =========================================================================

  ipcMain.handle('wor:getSession', async (_event, batchId: string) => {
    try {
      const batchDir = sharedBatchOrchestrationService.getBatchDir(batchId)
      return sharedWorBatchExportService.loadSession(batchDir)
    } catch (err: any) {
      logError(`wor:getSession error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle('wor:getOverlay', async (_event, batchId: string) => {
    try {
      const batchDir = sharedBatchOrchestrationService.getBatchDir(batchId)
      return sharedWorBatchExportService.loadOverlay(batchDir)
    } catch (err: any) {
      logError(`wor:getOverlay error: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle(
    'wor:exportPackage',
    async (
      _event,
      input: {
        batchId: string
        databaseContext?: DatabaseContext
        allowOfflineEmptyCatalog?: boolean
        saveWithDialog?: boolean
      }
    ) => {
      try {
        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const batchManifest = await sharedBatchOrchestrationService.loadBatchManifest(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const matchingManifest = new CatalogMatchingOrchestrator(
          undefined,
          undefined,
          undefined,
          undefined,
          sharedBatchOrchestrationService.getBatchesBaseDir()
        ).loadEffectiveManifestForRead(input.batchId)
        const wprSession = sharedWprBatchExportService.loadSession(batchDir)
        const allowOfflineFallback = Boolean(
          input.allowOfflineEmptyCatalog &&
            process.env.WIFRAN_OFFLINE_UAT === '1' &&
            ctx === 'DEVELOPMENT_TEST'
        )

        const exportRes = await withOptionalDbClient(ctx, { allowOfflineFallback }, async (client) => {
          let catalogSnapshot: WprCatalogSnapshotData
          if (client) {
            catalogSnapshot = await loadActiveCatalogSnapshotFromDb(client)
          } else if (allowOfflineFallback) {
            catalogSnapshot = {
              brands: [],
              products: []
            }
          } else {
            throw new Error(`DATABASE_CONNECTION_UNAVAILABLE: Unable to load authoritative catalog snapshot for WOR export (${ctx}).`)
          }

          return await sharedWorBatchExportService.exportRecoveryPackage({
            batchId: input.batchId,
            batchDir,
            offers,
            batchManifest,
            matchingManifest,
            wprSession,
            databaseContext: ctx,
            catalogSnapshot,
            pgClient: client,
            allowOfflineEmptyCatalog: Boolean(input.allowOfflineEmptyCatalog && !client)
          })
        })

        let savedPath: string | null = null
        let canceledSave = false
        if (input.saveWithDialog && exportRes.exported && exportRes.exportRecord?.zipPath && fs.existsSync(exportRes.exportRecord.zipPath)) {
          const pick = await dialog.showSaveDialog({
            title: `Save WOR Input ZIP (${exportRes.exportRecord.recoveryId})`,
            defaultPath: exportRes.exportRecord.zipFileName,
            filters: [{ name: 'ZIP Archives', extensions: ['zip'] }]
          })
          if (pick.canceled || !pick.filePath) {
            canceledSave = true
          } else {
            fs.copyFileSync(exportRes.exportRecord.zipPath, pick.filePath)
            savedPath = pick.filePath
          }
        }

        return {
          ...exportRes,
          savedPath,
          canceledSave
        }
      } catch (err: any) {
        logError(`wor:exportPackage error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wor:downloadZip',
    async (_event, input: { batchId: string; recoveryId?: string }) => {
      try {
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const session = sharedWorBatchExportService.loadSession(batchDir)
        if (!session) throw new Error(`No WOR recovery session found for batch ${input.batchId}`)
        const target =
          (input.recoveryId
            ? session.exports.find((e) => e.recoveryId === input.recoveryId)
            : session.exports.find((e) => e.recoveryId === session.activeRecoveryId && e.status !== 'superseded') ||
              [...session.exports].reverse().find((e) => e.status !== 'superseded')) ?? null
        if (!target || !fs.existsSync(target.zipPath)) {
          throw new Error(`WOR input ZIP not found for recovery job ${input.recoveryId || session.activeRecoveryId || 'latest'}.`)
        }
        const pick = await dialog.showSaveDialog({
          title: `Save WOR Input ZIP (${target.recoveryId})`,
          defaultPath: target.zipFileName,
          filters: [{ name: 'ZIP Archives', extensions: ['zip'] }]
        })
        if (pick.canceled || !pick.filePath) {
          return { canceled: true, savedPath: null }
        }
        fs.copyFileSync(target.zipPath, pick.filePath)
        return {
          canceled: false,
          savedPath: pick.filePath,
          sha256: target.inputArchiveSha256
        }
      } catch (err: any) {
        logError(`wor:downloadZip error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wor:previewImport',
    async (
      _event,
      input: {
        batchId: string
        rawJsonText?: string
        fileName?: string
        databaseContext?: DatabaseContext
        allowOfflineEmptyCatalog?: boolean
      }
    ) => {
      try {
        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        let rawJsonText = input.rawJsonText ?? ''
        let fileName = input.fileName ?? null
        if (!rawJsonText) {
          const pick = await dialog.showOpenDialog({
            title: 'Select WOR v1.0 Output JSON File',
            properties: ['openFile'],
            filters: [{ name: 'WOR JSON', extensions: ['json'] }]
          })
          if (pick.canceled || pick.filePaths.length === 0) {
            return { canceled: true, fileName: null, rawJsonText: null, preview: null }
          }
          const chosen = pick.filePaths[0]
          fileName = path.basename(chosen)
          rawJsonText = fs.readFileSync(chosen, 'utf8')
        }

        const batchManifest = await sharedBatchOrchestrationService.loadBatchManifest(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId, {
          skipWorOverlay: true
        })
        const allowOfflineFallback = Boolean(
          input.allowOfflineEmptyCatalog &&
            process.env.WIFRAN_OFFLINE_UAT === '1' &&
            ctx === 'DEVELOPMENT_TEST'
        )
        const preview = await withOptionalDbClient(ctx, { allowOfflineFallback }, async (client) => {
          const catalogSnapshot = client
            ? await loadActiveCatalogSnapshotFromDb(client)
            : allowOfflineFallback
              ? ({ brands: [], products: [] } as WprCatalogSnapshotData)
              : undefined
          return await sharedWorRecoveryImportService.previewRecoveryJson({
            batchDir,
            rawJsonText,
            offers,
            batchManifest,
            catalogSnapshot,
            pgClient: client,
            allowIsolatedTestDb: Boolean(input.allowOfflineEmptyCatalog && !client)
          })
        })
        return {
          canceled: false,
          fileName,
          rawJsonText,
          preview
        }
      } catch (err: any) {
        logError(`wor:previewImport error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wor:importResult',
    async (
      _event,
      input: {
        batchId: string
        rawJsonText: string
        fileName?: string | null
        databaseContext?: DatabaseContext
        allowOfflineEmptyCatalog?: boolean
      }
    ) => {
      try {
        const ctx = resolveTargetDbContext(input.databaseContext)
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const batchManifest = await sharedBatchOrchestrationService.loadBatchManifest(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId, {
          skipWorOverlay: true
        })
        const allowOfflineFallback = Boolean(
          input.allowOfflineEmptyCatalog &&
            process.env.WIFRAN_OFFLINE_UAT === '1' &&
            ctx === 'DEVELOPMENT_TEST'
        )
        return await withOptionalDbClient(ctx, { allowOfflineFallback }, async (client) => {
          const catalogSnapshot = client
            ? await loadActiveCatalogSnapshotFromDb(client)
            : allowOfflineFallback
              ? ({
                  brands: [],
                  products: []
                } as WprCatalogSnapshotData)
              : undefined
          return await sharedWorRecoveryImportService.importRecoveryJson({
            batchDir,
            rawJsonText: input.rawJsonText,
            fileName: input.fileName ?? null,
            offers,
            batchManifest,
            catalogSnapshot,
            pgClient: client,
            allowIsolatedTestDb: Boolean(input.allowOfflineEmptyCatalog && !client)
          })
        })
      } catch (err: any) {
        logError(`wor:importResult error: ${err.message}`)
        throw err
      }
    }
  )

  ipcMain.handle(
    'wor:applyOperatorAction',
    async (
      _event,
      input: {
        batchId: string
        batchOfferKey: string
        action: 'approve' | 'correct' | 'defer' | 'discard'
        patch?: Record<string, any>
      }
    ) => {
      try {
        const batchDir = sharedBatchOrchestrationService.getBatchDir(input.batchId)
        const offers = await sharedBatchOrchestrationService.getUnifiedBatchOffers(input.batchId)
        const target = offers.find((o) => o.batchOfferKey === input.batchOfferKey)
        if (!target) {
          throw new Error(`Offer "${input.batchOfferKey}" not found in batch ${input.batchId}.`)
        }
        const overlay = sharedWorRecoveryImportService.applyOperatorExceptionAction({
          batchDir,
          offer: target,
          action: input.action,
          patch: input.patch
        })
        return { overlay }
      } catch (err: any) {
        logError(`wor:applyOperatorAction error: ${err.message}`)
        throw err
      }
    }
  )
}

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { BatchOrchestrationService } from '../batchOrchestrationService'
import { CatalogMatchingOrchestrator } from '../catalogMatchingOrchestrator'
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier'

const REPO_OTHAIM_DIR = path.resolve(process.cwd(), 'Extracts/batches/batch-2026-12-02T14-42-33-39e8b1')
const OTHAIM_BATCH_ID = 'batch-2026-12-02T14-42-33-39e8b1'
const NESCAFE_KEY = `${OTHAIM_BATCH_ID}:leaflet-001:60:leaflet-001_p060_009`

function copyDirRewrite(srcDir: string, dstDir: string, oldPrefix: string, newPrefix: string): void {
  fs.mkdirSync(dstDir, { recursive: true })
  const escapedOld = oldPrefix.replace(/\\/g, '\\\\')
  const escapedNew = newPrefix.replace(/\\/g, '\\\\')
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name)
    const dstPath = path.join(dstDir, entry.name)
    if (entry.isDirectory()) {
      copyDirRewrite(srcPath, dstPath, oldPrefix, newPrefix)
    } else if (entry.name.endsWith('.json')) {
      const raw = fs.readFileSync(srcPath, 'utf8')
      const rewritten = raw.split(escapedOld).join(escapedNew).split(oldPrefix).join(newPrefix)
      fs.writeFileSync(dstPath, rewritten, 'utf8')
    } else {
      fs.copyFileSync(srcPath, dstPath)
    }
  }
}

describe('WIFRAN — Step 3 Protected Othaim Batch Approval Persistence', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-step3-backend-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      // best effort cleanup
    }
  })

  it('preserves 776 offers, excludes already-approved Nescafe #113 from bulk approval, keeps Ready count stable, and survives reopen', async () => {
    if (!fs.existsSync(REPO_OTHAIM_DIR)) return
    const batchesDir = path.join(tmpRoot, 'batches')
    const othaimCopyDir = path.join(batchesDir, OTHAIM_BATCH_ID)
    copyDirRewrite(REPO_OTHAIM_DIR, othaimCopyDir, REPO_OTHAIM_DIR, othaimCopyDir)

    const batchSvc = new BatchOrchestrationService(batchesDir)
    const offers = await batchSvc.getUnifiedBatchOffers(OTHAIM_BATCH_ID)
    expect(offers).toHaveLength(776)

    const nescafeOffer = offers.find((o) => o.batchOfferKey === NESCAFE_KEY)
    expect(nescafeOffer).toBeDefined()
    expect(nescafeOffer?.sourcePage).toBe(60)
    expect(nescafeOffer?.sourceFileName).toBeTruthy()

    const orch1 = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, batchesDir)
    // Reset Nescafe #113 to 'proposed' to verify full approval lifecycle on protected copy
    const proposedManifest = orch1.applyOperatorDecision({
      batchId: OTHAIM_BATCH_ID,
      batchOfferKey: NESCAFE_KEY,
      decision: 'proposed',
      linkedPermanentProductId: '113'
    })
    const triageBefore = summarizeBatchReviewTriage({
      offers,
      manifest: proposedManifest,
      targetDatabaseContext: 'PRODUCTION_UI'
    })
    expect(triageBefore.byOfferKey[NESCAFE_KEY]?.category).toBe('ready')
    expect(triageBefore.byOfferKey[NESCAFE_KEY]?.canBulkApprove).toBe(true)
    const bulkCountBefore = Object.values(triageBefore.byOfferKey).filter((t) => t.canBulkApprove).length
    expect(bulkCountBefore).toBe(1)

    // Approve Nescafe #113 individually
    const approvedManifest = orch1.applyOperatorDecision({
      batchId: OTHAIM_BATCH_ID,
      batchOfferKey: NESCAFE_KEY,
      decision: 'approved',
      linkedPermanentProductId: '113'
    })
    const triageAfter = summarizeBatchReviewTriage({
      offers,
      manifest: approvedManifest,
      targetDatabaseContext: 'PRODUCTION_UI'
    })
    expect(triageAfter.readyCount).toBe(triageBefore.readyCount)
    expect(triageAfter.byOfferKey[NESCAFE_KEY]?.canBulkApprove).toBe(false)
    expect(Object.values(triageAfter.byOfferKey).filter((t) => t.canBulkApprove)).toHaveLength(0)

    // Repeated approval is idempotent
    const repeatedManifest = orch1.applyOperatorDecision({
      batchId: OTHAIM_BATCH_ID,
      batchOfferKey: NESCAFE_KEY,
      decision: 'approved',
      linkedPermanentProductId: '113'
    })
    expect(repeatedManifest.proposals[NESCAFE_KEY]?.operatorDecision).toBe('approved')

    // Reopen from fresh orchestrator instance (restart simulation)
    const orchReopened = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, batchesDir)
    const reloaded = orchReopened.loadManifest(OTHAIM_BATCH_ID)
    expect(reloaded?.proposals[NESCAFE_KEY]?.operatorDecision).toBe('approved')
    expect(reloaded?.proposals[NESCAFE_KEY]?.matchedProductId).toBe('113')

    // Unresolved / blocked offers are never eligible for bulk approval
    const nonReady = Object.values(triageAfter.byOfferKey).filter((t) => t.category !== 'ready')
    expect(nonReady.every((t) => !t.canBulkApprove)).toBe(true)
  }, 30000)
})

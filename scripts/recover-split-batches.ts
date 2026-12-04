import path from 'path'
import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService'
import { getSupabaseAdminClient } from '../src/main/db/supabaseAdminClient'
import { GeminiCostLedgerService } from '../src/main/ocr/geminiCostLedgerService'
import { LEAFLET_AI_CAP_USD } from '../src/shared/types/costAccounting'

interface CliArgs {
  parentBatchId: string
  childBatchId: string
  batchesDir?: string
  recoverChild: boolean
  onlineCatalog: boolean
}

function parseArgs(argv: string[]): CliArgs {
  let parentBatchId = ''
  let childBatchId = ''
  let batchesDir: string | undefined
  let recoverChild = false
  let onlineCatalog = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--parent' && argv[i + 1]) {
      parentBatchId = argv[++i]
    } else if (arg === '--child' && argv[i + 1]) {
      childBatchId = argv[++i]
    } else if (arg === '--batches-dir' && argv[i + 1]) {
      batchesDir = path.resolve(argv[++i])
    } else if (arg === '--recover-child') {
      recoverChild = true
    } else if (arg === '--online-catalog') {
      onlineCatalog = true
    }
  }

  if (!parentBatchId || !childBatchId) {
    console.error(
      'Usage: npx tsx scripts/recover-split-batches.ts --parent <parentBatchId> --child <childBatchId> [--batches-dir <dir>] [--recover-child] [--online-catalog]'
    )
    process.exit(1)
  }

  return { parentBatchId, childBatchId, batchesDir, recoverChild, onlineCatalog }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const orchestrator = new BatchOrchestrationService(args.batchesDir)

  const reconciliation = await orchestrator.reconcileSplitBatchPair({
    parentBatchId: args.parentBatchId,
    childBatchId: args.childBatchId
  })

  let recovery: Awaited<ReturnType<BatchOrchestrationService['runDeterministicBatchRecovery']>> | null = null
  if (args.recoverChild) {
    let supabase: ReturnType<typeof getSupabaseAdminClient> | null = null
    if (args.onlineCatalog) {
      try {
        supabase = getSupabaseAdminClient()
      } catch (err: any) {
        console.warn(`[recover-split-batches] Online catalog client unavailable, using offline deterministic recovery: ${err?.message || String(err)}`)
      }
    }

    recovery = await orchestrator.runDeterministicBatchRecovery({
      batchId: args.childBatchId,
      supabase,
      databaseContext: 'PRODUCTION_UI'
    })
  }

  const ledgerSvc = new GeminiCostLedgerService(args.batchesDir)
  const parentSummary = ledgerSvc.computeCostSummary({
    batchId: args.parentBatchId,
    manifest: reconciliation.parentManifest
  })
  const childSummary = ledgerSvc.computeCostSummary({
    batchId: args.childBatchId,
    manifest: reconciliation.childManifest
  })

  const report = {
    reconciledAt: new Date().toISOString(),
    paidRequestsDispatched: 0,
    leafletAiCapUsd: LEAFLET_AI_CAP_USD,
    ledgerReconciliation: reconciliation.ledgerReconciliation,
    parentBatch: {
      batchId: reconciliation.parentManifest.batchId,
      status: reconciliation.parentManifest.status,
      activeLeaflets: reconciliation.parentManifest.leaflets.filter((l) => l.transferStatus !== 'transferred').length,
      transferredLeaflets: reconciliation.parentManifest.leaflets.filter((l) => l.transferStatus === 'transferred').length,
      totalOffers: reconciliation.parentManifest.totals.totalOffers,
      totalCostUsd: reconciliation.parentManifest.totals.totalCostUsd,
      perLeafletBudgets: parentSummary.perLeafletBudgets || []
    },
    childBatch: {
      batchId: reconciliation.childManifest.batchId,
      status: reconciliation.childManifest.status,
      activeLeaflets: reconciliation.childManifest.leaflets.filter((l) => l.transferStatus !== 'transferred').length,
      pagesProcessed: reconciliation.childManifest.totals.pagesProcessed,
      totalPages: reconciliation.childManifest.totals.totalPages,
      totalOffers: reconciliation.childManifest.totals.totalOffers,
      totalCostUsd: reconciliation.childManifest.totals.totalCostUsd,
      perLeafletBudgets: childSummary.perLeafletBudgets || []
    },
    ...(recovery
      ? {
          deterministicRecovery: {
            deterministicRepairsCount: recovery.deterministicRepairsCount,
            clearedStaleBlockingErrorsCount: recovery.clearedStaleBlockingErrorsCount,
            triageSummary: recovery.triageSummary,
            matchingRequirement: recovery.matchingRequirement,
            paidRequestsDispatched: recovery.paidRequestsDispatched
          }
        }
      : {})
  }

  console.log(JSON.stringify(report, null, 2))
}

main().catch((err) => {
  console.error('[recover-split-batches] Failed:', err)
  process.exit(1)
})

/**
 * WPR-010B Owner-Controlled Production Repair & Offer Display Image Backfill CLI
 *
 * SAFETY:
 * - Defaults to STRICT READ-ONLY DRY RUN (`dryRun = true`).
 * - Live execution requires BOTH `--execute-authorized-repair` AND `--confirm-project=swratbmclahjyekouned`.
 * - Never mutates schema, deletes offers/products, or alters commercial facts/prices.
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  createGuardedPgClient,
  PRODUCTION_PROJECT_REF,
  resolveDatabaseConfig
} from '../src/main/db/databaseEnvironmentResolver'
import { createGuardedStorageAdapter } from '../src/main/storage/stagedStorageLifecycleService'
import { detectImageMimeType } from '../src/main/db/productImageEnrichmentService'
import {
  assessWpr010bProductionRepair,
  executeWpr010bProductionRepair,
  type LocalCropEvidenceRecord
} from '../src/main/db/wpr010bProductionRepairService'

function buildReadOnlyLocalCropEvidenceIndex(): Map<string, LocalCropEvidenceRecord[]> {
  const index = new Map<string, LocalCropEvidenceRecord[]>()
  const batchesRoot = path.resolve(process.cwd(), 'Extracts', 'batches')
  if (!fs.existsSync(batchesRoot)) return index

  for (const batchEntry of fs.readdirSync(batchesRoot, { withFileTypes: true })) {
    if (!batchEntry.isDirectory()) continue
    const workspacesDir = path.join(batchesRoot, batchEntry.name, 'workspaces')
    if (!fs.existsSync(workspacesDir)) continue
    for (const wsEntry of fs.readdirSync(workspacesDir, { withFileTypes: true })) {
      if (!wsEntry.isDirectory()) continue
      const cropsDir = path.join(workspacesDir, wsEntry.name, 'crops')
      if (!fs.existsSync(cropsDir)) continue
      for (const pageEntry of fs.readdirSync(cropsDir, { withFileTypes: true })) {
        if (!pageEntry.isDirectory()) continue
        const pageDir = path.join(cropsDir, pageEntry.name)
        for (const itemEntry of fs.readdirSync(pageDir, { withFileTypes: true })) {
          if (!itemEntry.isDirectory()) continue
          const cardPath = path.join(pageDir, itemEntry.name, 'offer_card_crop.webp')
          if (!fs.existsSync(cardPath)) continue
          const buf = fs.readFileSync(cardPath)
          if (buf.length === 0) continue
          const det = detectImageMimeType(buf)
          if (!det) continue
          const contentSha256 = crypto.createHash('sha256').update(buf).digest('hex')
          const list = index.get(itemEntry.name) || []
          if (!list.some((x) => x.contentSha256 === contentSha256)) {
            list.push({
              sourceItemNumber: itemEntry.name,
              localCropPath: cardPath,
              contentSha256,
              mimeType: det.mimeType,
              byteSize: buf.length
            })
            index.set(itemEntry.name, list)
          }
        }
      }
    }
  }
  return index
}

async function main() {
  const args = process.argv.slice(2)
  const executeFlag = args.includes('--execute-authorized-repair')
  const projectConfirm = args.find((a) => a.startsWith('--confirm-project='))?.split('=')[1]
  const skipClassification = args.includes('--skip-classification')
  const skipImages = args.includes('--skip-images')

  const config = resolveDatabaseConfig('PRODUCTION_UI')
  if (config.projectRef !== PRODUCTION_PROJECT_REF) {
    throw new Error(`ABORT: Target project ref "${config.projectRef}" !== "${PRODUCTION_PROJECT_REF}".`)
  }

  const client = createGuardedPgClient('PRODUCTION_UI')
  const storageAdapter = createGuardedStorageAdapter('PRODUCTION_UI')
  await client.connect()

  const localCropEvidenceBySourceItem = buildReadOnlyLocalCropEvidenceIndex()

  try {
    if (!executeFlag) {
      const report = await assessWpr010bProductionRepair({
        pgClient: client,
        storageAdapter,
        context: 'PRODUCTION_UI',
        targetProjectRef: config.projectRef,
        includeCandidateDetails: false,
        localCropEvidenceBySourceItem
      })
      console.log(JSON.stringify({ mode: 'READ_ONLY_DRY_RUN', localIndexedCropsCount: localCropEvidenceBySourceItem.size, report }, null, 2))
      return
    }

    if (projectConfirm !== PRODUCTION_PROJECT_REF) {
      throw new Error(
        `ABORT: Live execution requires explicit --confirm-project=${PRODUCTION_PROJECT_REF} authorization flag.`
      )
    }

    const res = await executeWpr010bProductionRepair({
      pgClient: client,
      storageAdapter,
      context: 'PRODUCTION_UI',
      targetProjectRef: config.projectRef,
      operatorId: 'owner_wpr010b_repair',
      dryRun: false,
      executeClassificationRepair: !skipClassification,
      executeImageBackfill: !skipImages,
      storageConcurrency: 6,
      localCropEvidenceBySourceItem
    })
    console.log(JSON.stringify({ mode: 'EXECUTED', res }, null, 2))
  } finally {
    await client.end()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

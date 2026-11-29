/**
 * Standalone Post-Migration Physical Compaction Script (PRODUCTION)
 *
 * Runs VACUUM FULL public.offers and public.products during a designated
 * maintenance window. Decoupled from the schema migration to prevent
 * ACCESS EXCLUSIVE table lock contention during DDL deployment.
 *
 * Requires:
 *   - WIFRAN_PRODUCTION_MAINTENANCE_CONFIRMED=1
 *   - --allow-production-admin-operation flag
 */

import {
  createGuardedPgClient,
  resolveDatabaseConfig,
  assertProductionMaintenanceAuthorized,
  PRODUCTION_PROJECT_REF
} from '../src/main/db/databaseEnvironmentResolver'

async function runProductionVacuumFull() {
  console.log('=================================================================')
  console.log('  STANDALONE PRODUCTION PHYSICAL COMPACTION (VACUUM FULL)        ')
  console.log('  Target Project: swratbmclahjyekouned                           ')
  console.log('=================================================================\n')

  // 1. Enforce maintenance authorization guards
  assertProductionMaintenanceAuthorized('run-production-vacuum-full.ts')

  // 2. Validate configuration
  const config = resolveDatabaseConfig('PRODUCTION_UI')
  if (config.projectRef !== PRODUCTION_PROJECT_REF) {
    throw new Error(`CRITICAL ABORT: Target project ref is "${config.projectRef}", expected "${PRODUCTION_PROJECT_REF}"!`)
  }

  const client = createGuardedPgClient('PRODUCTION_UI')
  await client.connect()

  try {
    console.log('Starting VACUUM FULL on public.offers...')
    const t0 = Date.now()
    await client.query("SET lock_timeout = '10s';")
    await client.query('VACUUM FULL public.offers;')
    console.log(`✓ VACUUM FULL public.offers completed in ${Date.now() - t0}ms!`)

    console.log('Starting VACUUM FULL on public.products...')
    const t1 = Date.now()
    await client.query("SET lock_timeout = '10s';")
    await client.query('VACUUM FULL public.products;')
    console.log(`✓ VACUUM FULL public.products completed in ${Date.now() - t1}ms!`)

    console.log('\n=================================================================')
    console.log('  PHYSICAL STORAGE RECLAMATION COMPLETED SUCCESSFULLY!           ')
    console.log('=================================================================\n')
  } finally {
    await client.end()
  }
}

runProductionVacuumFull().catch(err => {
  console.error('\nVacuum Full aborted with fatal error:', err)
  process.exit(1)
})

/**
 * Controlled Stages C, D, E & F Deployment to PRODUCTION (swratbmclahjyekouned)
 *
 * Sequentially applies Migrations 014, 015, and 016 with complete safety guards:
 *   - 014: Rehabilitates offer_sources & decouples readiness RPC from dormant alias tables
 *   - 015: Redefines v_consumer_offers with 17 dynamic projections (exact 98-column contract)
 *   - 016: Drops 57 non-retained columns from public.offers and drops 6 dormant tables
 *
 * Hard safety guards enforce:
 *   - Target project ref is strictly swratbmclahjyekouned
 *   - WIFRAN_PRODUCTION_MAINTENANCE_CONFIRMED=1 in env
 *   - --allow-production-admin-operation in process.argv
 *   - Complete pre-consolidation snapshot backup taken before any DDL
 *   - Migration 013 is already applied
 *   - Migrations 014, 015, 016 are pending
 *   - Baseline counts (30 offers, 29 products, 22 product images, 4 display images) match exactly
 *   - 5s lock timeout and 30s statement timeout per migration
 *   - Post-deployment structural validation (offers=47 cols, view=98 cols, dormant tables=0)
 *   - Full row count conservation check
 */

import fs from 'fs'
import path from 'path'
import {
  createGuardedPgClient,
  resolveDatabaseConfig,
  assertProductionMaintenanceAuthorized,
  PRODUCTION_PROJECT_REF
} from '../src/main/db/databaseEnvironmentResolver'

const MIGRATIONS_TO_APPLY = [
  {
    id: '014_wifran_decouple_readiness_and_wire_documents.sql',
    path: 'project-knowledge/wifran_docs/014_wifran_decouple_readiness_and_wire_documents.sql'
  },
  {
    id: '015_wifran_v_consumer_offers_derived_projections.sql',
    path: 'project-knowledge/wifran_docs/015_wifran_v_consumer_offers_derived_projections.sql'
  },
  {
    id: '016_wifran_drop_deprecated_columns_and_tables.sql',
    path: 'project-knowledge/wifran_docs/016_wifran_drop_deprecated_columns_and_tables.sql'
  }
]

async function deployConsolidationToProd() {
  console.log('=================================================================')
  console.log('  CONTROLLED CONSOLIDATION DEPLOYMENT TO PRODUCTION             ')
  console.log('  Target Project: swratbmclahjyekouned                           ')
  console.log('=================================================================\n')

  // 1. Enforce maintenance authorization guards
  assertProductionMaintenanceAuthorized('deploy-consolidation-to-prod.ts')

  // 2. Validate configuration
  const config = resolveDatabaseConfig('PRODUCTION_UI')
  console.log(`Context: ${config.context}`)
  console.log(`Target Project Ref: ${config.projectRef}`)
  console.log(`Target Host: ${config.dbHost}:${config.dbPort}`)

  if (config.projectRef !== PRODUCTION_PROJECT_REF) {
    throw new Error(`CRITICAL ABORT: Target project ref is "${config.projectRef}", expected "${PRODUCTION_PROJECT_REF}"!`)
  }

  // 3. Connect to Production
  const client = createGuardedPgClient('PRODUCTION_UI')
  await client.connect()

  try {
    // 4. Preflight checks
    console.log('\n--- 1. Preflight Verification ---')
    const existingMigRes = await client.query<{ id: string }>(`
      SELECT id FROM public._applied_migrations ORDER BY applied_at;
    `)
    const appliedSet = new Set(existingMigRes.rows.map(r => r.id))
    console.log(`Recorded migrations in Production: ${appliedSet.size}`)

    for (const req of [
      '011_wifran_mvp_candidate_consumer_visibility.sql',
      '012_wifran_offer_display_image_precedence.sql',
      '013_wifran_product_verification_defaults.sql'
    ]) {
      if (!appliedSet.has(req)) {
        throw new Error(`CRITICAL ABORT: Prerequisite migration ${req} is NOT recorded in Production _applied_migrations!`)
      }
    }
    console.log('  ✓ Prerequisite migrations 011, 012, 013 verified present.')

    for (const mig of MIGRATIONS_TO_APPLY) {
      if (appliedSet.has(mig.id)) {
        throw new Error(`CRITICAL ABORT: Migration ${mig.id} is ALREADY recorded in Production _applied_migrations!`)
      }
      console.log(`  ✓ Migration ${mig.id} is verified pending.`)
    }

    // Baseline row count validation
    const countRes = await client.query(`
      SELECT
        (SELECT count(*)::int FROM public.offers) as offers_count,
        (SELECT count(*)::int FROM public.products) as products_count,
        (SELECT count(*)::int FROM public.product_images) as pi_count,
        (SELECT count(*)::int FROM public.offer_display_images) as odi_count;
    `)
    const c = countRes.rows[0]
    console.log(`Baseline counts: offers=${c.offers_count}, products=${c.products_count}, product_images=${c.pi_count}, offer_display_images=${c.odi_count}`)
    if (c.offers_count !== 30 || c.products_count !== 29 || c.pi_count !== 22 || c.odi_count !== 4) {
      throw new Error(`CRITICAL ABORT: Unexpected row count baseline (expected 30 offers, 29 products, 22 pi, 4 odi; got ${JSON.stringify(c)})`)
    }
    console.log('  ✓ Baseline row counts match expected Production state.')

    // 5. Pre-Consolidation Snapshot Backup
    console.log('\n--- 2. Capturing Pre-Consolidation Snapshot Backup ---')
    const backupDir = path.resolve(process.cwd(), 'backups/prod_consolidation')
    fs.mkdirSync(backupDir, { recursive: true })

    const tablesToBackup = [
      '_applied_migrations', 'supermarkets', 'products', 'offers',
      'product_images', 'offer_display_images', 'offer_sources', 'categories',
      'brands', 'cities', 'regions', 'publication_operations',
      'publication_journal_mutations', 'product_alias_proposals',
      'product_alias_audit_log', 'import_batches', 'import_rows',
      'validation_errors', 'offer_visual_group_members'
    ]

    const fullDump: Record<string, any[]> = {}
    for (const tbl of tablesToBackup) {
      try {
        const r = await client.query(`SELECT * FROM public.${tbl};`)
        fullDump[tbl] = r.rows
        console.log(`  - Backed up public.${tbl}: ${r.rows.length} rows`)
      } catch (err: any) {
        console.log(`  - Skipped ${tbl} (${err.message.split('\n')[0]})`)
      }
    }

    const viewRes = await client.query(`
      SELECT table_name, view_definition
      FROM information_schema.views
      WHERE table_schema = 'public';
    `)
    fullDump['_views'] = viewRes.rows

    const backupFile = path.join(
      backupDir,
      `prod_pre_consolidation_${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    )
    fs.writeFileSync(backupFile, JSON.stringify(fullDump, null, 2))
    console.log(`✓ Backup saved: ${backupFile}`)

    // 6. Apply migrations sequentially with lock timeouts
    console.log('\n--- 3. Sequentially Applying Consolidation Migrations ---')
    for (const mig of MIGRATIONS_TO_APPLY) {
      console.log(`\n-----------------------------------------------------------------`)
      console.log(`Applying: ${mig.id}`)
      console.log(`File:     ${mig.path}`)

      const fullPath = path.resolve(process.cwd(), mig.path)
      const sql = fs.readFileSync(fullPath, 'utf8')

      const startMs = Date.now()
      try {
        await client.query("SET lock_timeout = '5s';")
        await client.query("SET statement_timeout = '30s';")
        await client.query(sql)

        await client.query(
          `INSERT INTO public._applied_migrations (id, applied_at)
           VALUES ($1, now())
           ON CONFLICT (id) DO UPDATE SET applied_at = now();`,
          [mig.id]
        )
        const durationMs = Date.now() - startMs
        console.log(`✓ Migration ${mig.id} applied and registered successfully in ${durationMs}ms!`)
      } catch (err: any) {
        console.error(`\n❌ CRITICAL FAILURE applying migration ${mig.id}!`)
        console.error(`Error details: ${err?.message || err}`)
        console.error('ABORTING DEPLOYMENT IMMEDIATELY.')
        throw err
      }
    }

    // 7. Table Statistics Refresh (VACUUM ANALYZE - non-blocking)
    console.log('\n--- 4. Optimizer Statistics Refresh (VACUUM ANALYZE - non-blocking) ---')
    const vacOffersStart = Date.now()
    await client.query('VACUUM ANALYZE public.offers;')
    console.log(`✓ VACUUM ANALYZE public.offers completed in ${Date.now() - vacOffersStart}ms!`)

    const vacProdsStart = Date.now()
    await client.query('VACUUM ANALYZE public.products;')
    console.log(`✓ VACUUM ANALYZE public.products completed in ${Date.now() - vacProdsStart}ms!`)
    console.log('  ℹ Note: Full physical disk compaction (VACUUM FULL) is decoupled into standalone scripts/run-production-vacuum-full.ts to prevent exclusive lock contention during migration.')

    // 8. Post-Deployment Verification
    console.log('\n--- 5. Post-Deployment Structural & Data Verification ---')

    // Offers column count
    const offerColsRes = await client.query<{ column_name: string; data_type: string; ordinal_position: number }>(`
      SELECT column_name, data_type, ordinal_position
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
      ORDER BY ordinal_position;
    `)
    console.log(`Physical columns in public.offers: ${offerColsRes.rows.length}`)
    if (offerColsRes.rows.length !== 47) {
      throw new Error(`VERIFICATION FAILED: Expected 47 physical columns in public.offers, found ${offerColsRes.rows.length}!`)
    }
    console.log('  ✓ Exactly 47 canonical physical columns in public.offers!')

    // v_consumer_offers column count
    const viewColsRes = await client.query<{ column_name: string; data_type: string; ordinal_position: number }>(`
      SELECT column_name, data_type, ordinal_position
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
      ORDER BY ordinal_position;
    `)
    console.log(`Columns in public.v_consumer_offers: ${viewColsRes.rows.length}`)
    if (viewColsRes.rows.length !== 98) {
      throw new Error(`VERIFICATION FAILED: Expected 98 columns in public.v_consumer_offers, found ${viewColsRes.rows.length}!`)
    }
    console.log('  ✓ Exactly 98 columns in public.v_consumer_offers contract!')

    // Dormant tables dropped
    const dormantCheck = await client.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[]);
    `, [['import_batches', 'import_rows', 'validation_errors', 'product_alias_proposals', 'product_alias_audit_log', 'offer_visual_group_members']])
    console.log(`Dormant tables remaining: ${dormantCheck.rows.length}`)
    if (dormantCheck.rows.length > 0) {
      throw new Error(`VERIFICATION FAILED: Dormant tables still present: ${dormantCheck.rows.map(r => r.table_name).join(', ')}`)
    }
    console.log('  ✓ All 6 dormant tables completely dropped!')

    // Post-migration row counts check
    const postCountRes = await client.query(`
      SELECT
        (SELECT count(*)::int FROM public.offers) as offers_count,
        (SELECT count(*)::int FROM public.products) as products_count,
        (SELECT count(*)::int FROM public.product_images) as pi_count,
        (SELECT count(*)::int FROM public.offer_display_images) as odi_count;
    `)
    const postC = postCountRes.rows[0]
    console.log(`Post-migration counts: offers=${postC.offers_count}, products=${postC.products_count}, product_images=${postC.pi_count}, offer_display_images=${postC.odi_count}`)
    if (postC.offers_count !== 30 || postC.products_count !== 29 || postC.pi_count !== 22 || postC.odi_count !== 4) {
      throw new Error(`CRITICAL ABORT: Post-migration row count mismatch! Expected 30/29/22/4, got ${JSON.stringify(postC)}`)
    }
    console.log('  ✓ Row counts 100% strictly preserved!')

    // check_wifran_schema_readiness RPC
    const rpcRes = await client.query<{ readiness: any }>(`
      SELECT public.check_wifran_schema_readiness() as readiness;
    `)
    console.log('check_wifran_schema_readiness result:', rpcRes.rows[0].readiness)
    const r = rpcRes.rows[0].readiness
    if (!r.has_migration_010_pub_ops || !r.has_consumer_view_v_consumer_offers || !r.has_offers_source_unique_idx) {
      throw new Error(`VERIFICATION FAILED: Readiness RPC returned false on critical objects: ${JSON.stringify(r)}`)
    }
    console.log('  ✓ check_wifran_schema_readiness passed cleanly!')

    // Consumer view query test
    const viewQueryRes = await client.query(`
      SELECT id, title_ar, title_en, supermarket_id, offer_price, discount_amount, discount_percentage,
             exact_identity_status, scoped_assessments->>'exact_product_comparison' as exact_product_comparison, brand_state, display_unit_price_label_ar
      FROM public.v_consumer_offers
      LIMIT 10;
    `)
    console.log(`v_consumer_offers query test: read ${viewQueryRes.rows.length} rows successfully.`)
    console.log('  ✓ Sample row exact_identity_status:', viewQueryRes.rows[0]?.exact_identity_status)
    console.log('  ✓ Sample row brand_state:', viewQueryRes.rows[0]?.brand_state)

    console.log('\n=================================================================')
    console.log('  ALL CONSOLIDATION MIGRATIONS APPLIED SUCCESSFULLY TO PROD!    ')
    console.log('=================================================================\n')

  } finally {
    await client.end()
  }
}

deployConsolidationToProd().catch(err => {
  console.error('\nDeployment aborted with fatal error:', err)
  process.exit(1)
})

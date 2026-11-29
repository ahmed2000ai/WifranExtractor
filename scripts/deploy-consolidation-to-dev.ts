import { createGuardedPgClient, resolveDatabaseConfig } from '../src/main/db/databaseEnvironmentResolver'
import fs from 'fs'
import path from 'path'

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

async function deployConsolidationToDev() {
  console.log('=================================================================')
  console.log('  CONTROLLED STAGES C, D, E & F DEPLOYMENT TO DEV                ')
  console.log('  Target Project: gykrbpykjhpyrdrinkuk                           ')
  console.log('=================================================================\n')

  const config = resolveDatabaseConfig('DEVELOPMENT_TEST')
  console.log(`Context: ${config.context}`)
  console.log(`Target Project Ref: ${config.projectRef}`)
  console.log(`Target Host: ${config.dbHost}`)

  if (config.projectRef !== 'gykrbpykjhpyrdrinkuk') {
    throw new Error(`CRITICAL ABORT: Target project ref is "${config.projectRef}", expected "gykrbpykjhpyrdrinkuk"!`)
  }

  const client = createGuardedPgClient('DEVELOPMENT_TEST')
  await client.connect()

  try {
    // 1. Capture Pre-Consolidation Snapshot Backup
    console.log('\n--- 1. Capturing Pre-Consolidation Snapshot Backup ---')
    const backupDir = path.resolve(process.cwd(), 'backups/dev_consolidation')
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
      `dev_pre_consolidation_${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    )
    fs.writeFileSync(backupFile, JSON.stringify(fullDump, null, 2))
    console.log(`✓ Backup saved: ${backupFile}`)

    // 2. Check Existing Migrations
    console.log('\n--- 2. Checking Existing Applied Migrations ---')
    const existingMigRes = await client.query<{ id: string }>(`
      SELECT id FROM public._applied_migrations ORDER BY applied_at;
    `)
    const appliedSet = new Set(existingMigRes.rows.map(r => r.id))
    console.log('Applied migrations count:', appliedSet.size)

    for (const req of ['011_wifran_mvp_candidate_consumer_visibility.sql', '012_wifran_offer_display_image_precedence.sql', '013_wifran_product_verification_defaults.sql']) {
      if (!appliedSet.has(req)) {
        throw new Error(`CRITICAL: Prerequisite ${req} is missing in DEV!`)
      }
    }
    console.log('✓ Prerequisite migrations 011, 012, 013 verified present in DEV.')

    // 3. Sequentially Apply Migrations 014, 015, 016
    console.log('\n--- 3. Sequentially Applying Consolidation Migrations ---')
    for (const mig of MIGRATIONS_TO_APPLY) {
      console.log(`\nApplying: ${mig.id}`)
      const fullPath = path.resolve(process.cwd(), mig.path)
      const sql = fs.readFileSync(fullPath, 'utf8')

      const startMs = Date.now()
      try {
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
        console.error(`\n❌ FAILED applying migration ${mig.id}!`)
        console.error(`Error details: ${err?.message || err}`)
        throw err
      }
    }

    // 4. Physical Storage Reclaim (VACUUM FULL)
    console.log('\n--- 4. Physical Table Compaction (VACUUM FULL) ---')
    const vacOffersStart = Date.now()
    await client.query('VACUUM FULL public.offers;')
    console.log(`✓ VACUUM FULL public.offers completed in ${Date.now() - vacOffersStart}ms!`)

    const vacProdsStart = Date.now()
    await client.query('VACUUM FULL public.products;')
    console.log(`✓ VACUUM FULL public.products completed in ${Date.now() - vacProdsStart}ms!`)

    // 5. Post-Deployment Verification
    console.log('\n--- 5. Post-Deployment Structural Verification ---')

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
    console.log('✓ Exactly 47 canonical physical columns in public.offers!')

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
    console.log('✓ Exactly 98 columns in public.v_consumer_offers contract!')

    // Dormant tables dropped
    const dormantCheck = await client.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[]);
    `, [['import_batches', 'import_rows', 'validation_errors', 'product_alias_proposals', 'product_alias_audit_log', 'offer_visual_group_members']])
    console.log(`Dormant tables remaining: ${dormantCheck.rows.length}`)
    if (dormantCheck.rows.length > 0) {
      throw new Error(`VERIFICATION FAILED: Dormant tables still present: ${dormantCheck.rows.map(r => r.table_name).join(', ')}`)
    }
    console.log('✓ All 6 dormant tables completely dropped!')

    // check_wifran_schema_readiness RPC
    const rpcRes = await client.query<{ readiness: any }>(`
      SELECT public.check_wifran_schema_readiness() as readiness;
    `)
    console.log('check_wifran_schema_readiness result:', rpcRes.rows[0].readiness)
    const r = rpcRes.rows[0].readiness
    if (!r.has_migration_010_pub_ops || !r.has_consumer_view_v_consumer_offers || !r.has_offers_source_unique_idx) {
      throw new Error(`VERIFICATION FAILED: Readiness RPC returned false on critical objects: ${JSON.stringify(r)}`)
    }
    console.log('✓ check_wifran_schema_readiness passed cleanly!')

    console.log('\n=================================================================')
    console.log('  STAGES C, D, E & F DEPLOYMENT TO DEV COMPLETED SUCCESSFULLY!  ')
    console.log('=================================================================\n')

  } finally {
    await client.end()
  }
}

deployConsolidationToDev().catch((err) => {
  console.error('\nDeployment aborted with fatal error:', err)
  process.exit(1)
})

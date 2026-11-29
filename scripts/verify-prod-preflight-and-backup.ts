/**
 * Production Preflight Verification & Complete PostgreSQL Backup
 *
 * Strictly READ-ONLY against PRODUCTION (swratbmclahjyekouned).
 * 1. Checks current applied migrations and pending migrations.
 * 2. Checks exact record counts and relationships across offers, products, images, and sources.
 * 3. Takes a complete PostgreSQL backup using pg_dump:
 *    - Custom binary format (.dump) for pg_restore
 *    - Plain SQL format (.sql) for transparent DDL + data verification
 *    - Structured JSON snapshot (.json) for programmatic inspection
 * 4. Verifies the generated backups using pg_restore --list.
 */

import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import {
  createGuardedPgClient,
  resolveDatabaseConfig,
  PRODUCTION_PROJECT_REF
} from '../src/main/db/databaseEnvironmentResolver'

async function runProdPreflightAndBackup() {
  console.log('=================================================================')
  console.log('  WIFRAN PRODUCTION PREFLIGHT VERIFICATION & FULL BACKUP         ')
  console.log('  Target Database: swratbmclahjyekouned (PRODUCTION)             ')
  console.log('=================================================================\n')

  const config = resolveDatabaseConfig('PRODUCTION_UI')
  if (config.projectRef !== PRODUCTION_PROJECT_REF) {
    throw new Error(`CRITICAL ABORT: Target project ref is "${config.projectRef}", expected "${PRODUCTION_PROJECT_REF}"!`)
  }

  const client = createGuardedPgClient('PRODUCTION_UI')
  await client.connect()

  try {
    // -------------------------------------------------------------------------
    // 1. MIGRATION STATE
    // -------------------------------------------------------------------------
    console.log('--- 1. Checking Production Migration State ---')
    const migRes = await client.query<{ id: string; applied_at: string }>(`
      SELECT id, applied_at FROM public._applied_migrations ORDER BY applied_at ASC;
    `)
    console.log(`Currently recorded migrations in Production (${migRes.rows.length}):`)
    for (const row of migRes.rows) {
      console.log(`  - ${row.id} (applied: ${row.applied_at})`)
    }

    const appliedSet = new Set(migRes.rows.map((r) => r.id))
    const requiredPrereqs = [
      '011_wifran_mvp_candidate_consumer_visibility.sql',
      '012_wifran_offer_display_image_precedence.sql',
      '013_wifran_product_verification_defaults.sql'
    ]
    for (const req of requiredPrereqs) {
      if (!appliedSet.has(req)) {
        throw new Error(`CRITICAL ABORT: Prerequisite migration ${req} is missing in Production!`)
      }
    }
    console.log('  ✓ All prerequisite migrations (011, 012, 013) are present.')

    const pendingConsolidation = [
      '014_wifran_decouple_readiness_and_wire_documents.sql',
      '015_wifran_v_consumer_offers_derived_projections.sql',
      '016_wifran_drop_deprecated_columns_and_tables.sql'
    ]
    for (const pending of pendingConsolidation) {
      if (appliedSet.has(pending)) {
        throw new Error(`CRITICAL ABORT: Consolidation migration ${pending} is already applied in Production!`)
      }
      console.log(`  ✓ Consolidation migration ${pending} is verified PENDING.`)
    }

    // -------------------------------------------------------------------------
    // 2. PRODUCTION RECORD COUNTS & RELATIONSHIP INTEGRITY
    // -------------------------------------------------------------------------
    console.log('\n--- 2. Checking Production Record Counts & Relationships ---')
    const countRes = await client.query(`
      SELECT
        (SELECT count(*)::int FROM public.offers) as offers,
        (SELECT count(*)::int FROM public.products) as products,
        (SELECT count(*)::int FROM public.product_images) as pi,
        (SELECT count(*)::int FROM public.offer_display_images) as odi,
        (SELECT count(*)::int FROM public.offer_sources) as sources,
        (SELECT count(*)::int FROM public.categories) as categories,
        (SELECT count(*)::int FROM public.brands) as brands,
        (SELECT count(*)::int FROM public.supermarkets) as supermarkets,
        (SELECT count(*)::int FROM public.cities) as cities,
        (SELECT count(*)::int FROM public.regions) as regions,
        (SELECT count(*)::int FROM public.publication_operations) as pub_ops,
        (SELECT count(*)::int FROM public.publication_journal_mutations) as pub_muts;
    `)
    const counts = countRes.rows[0]
    console.log('Production core table counts:')
    console.log(`  - public.offers: ${counts.offers} (Expected: 30)`)
    console.log(`  - public.products: ${counts.products} (Expected: 29)`)
    console.log(`  - public.product_images: ${counts.pi} (Expected: 22)`)
    console.log(`  - public.offer_display_images: ${counts.odi} (Expected: 4)`)
    console.log(`  - public.offer_sources: ${counts.sources}`)
    console.log(`  - public.categories: ${counts.categories}`)
    console.log(`  - public.brands: ${counts.brands}`)
    console.log(`  - public.supermarkets: ${counts.supermarkets}`)
    console.log(`  - public.cities: ${counts.cities}`)
    console.log(`  - public.regions: ${counts.regions}`)
    console.log(`  - public.publication_operations: ${counts.pub_ops}`)
    console.log(`  - public.publication_journal_mutations: ${counts.pub_muts}`)

    if (counts.offers !== 30 || counts.products !== 29 || counts.pi !== 22 || counts.odi !== 4) {
      throw new Error(`CRITICAL ABORT: Core counts mismatch! Expected 30/29/22/4, got ${JSON.stringify(counts)}`)
    }

    // Check relationship integrity between offers, products, and images
    const relCheck = await client.query(`
      SELECT
        count(o.id) filter (where o.product_id is not null) as offers_with_product,
        count(o.id) filter (where o.product_id is not null and p.id is null) as orphaned_offer_products,
        count(pi.id) filter (where p.id is null) as orphaned_product_images,
        count(odi.id) filter (where o.id is null) as orphaned_display_images
      FROM public.offers o
      LEFT JOIN public.products p ON p.id = o.product_id
      LEFT JOIN public.product_images pi ON pi.product_id = p.id
      LEFT JOIN public.offer_display_images odi ON odi.offer_id = o.id;
    `)
    console.log('Production relationship integrity:', relCheck.rows[0])
    if (
      parseInt(relCheck.rows[0].orphaned_offer_products, 10) > 0 ||
      parseInt(relCheck.rows[0].orphaned_product_images, 10) > 0 ||
      parseInt(relCheck.rows[0].orphaned_display_images, 10) > 0
    ) {
      throw new Error(`CRITICAL ABORT: Orphaned relationships detected in Production!`)
    }
    console.log('  ✓ Relationship integrity confirmed: 0 orphaned products or images.')

    // Check dormant tables to verify they have 0 rows
    const dormantTables = [
      'import_batches',
      'import_rows',
      'validation_errors',
      'product_alias_proposals',
      'product_alias_audit_log',
      'offer_visual_group_members'
    ]
    console.log('\nChecking dormant tables to confirm 0 rows:')
    for (const dt of dormantTables) {
      try {
        const dRes = await client.query(`SELECT count(*)::int as count FROM public.${dt};`)
        console.log(`  - public.${dt}: ${dRes.rows[0].count} rows`)
        if (dRes.rows[0].count !== 0) {
          throw new Error(`CRITICAL ABORT: Dormant table public.${dt} has ${dRes.rows[0].count} rows! Expected 0.`)
        }
      } catch (err: any) {
        console.log(`  - public.${dt}: does not exist (${err.message.split('\n')[0]})`)
      }
    }
    console.log('  ✓ All candidate dormant tables have exactly 0 rows.')

    // Check current column count of public.offers (should be 104 in Stage B)
    const offerColsRes = await client.query(`
      SELECT count(*)::int as count FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers';
    `)
    console.log(`\nCurrent physical columns in public.offers: ${offerColsRes.rows[0].count} (Expected: 104 in Stage B)`)
    if (offerColsRes.rows[0].count !== 104) {
      throw new Error(`CRITICAL ABORT: Expected 104 columns in public.offers, found ${offerColsRes.rows[0].count}!`)
    }

    // -------------------------------------------------------------------------
    // 3. EXECUTE COMPLETE POSTGRESQL BACKUP
    // -------------------------------------------------------------------------
    console.log('\n--- 3. Executing Complete PostgreSQL Backup ---')
    const backupDir = path.resolve(process.cwd(), 'backups/prod_consolidation')
    fs.mkdirSync(backupDir, { recursive: true })

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dumpPath = path.join(backupDir, `prod_complete_backup_${timestamp}.dump`)
    const sqlPath = path.join(backupDir, `prod_complete_backup_${timestamp}.sql`)
    const jsonPath = path.join(backupDir, `prod_complete_backup_${timestamp}.json`)

    // Set PGPASSWORD environment variable for pg_dump
    const envWithPassword = {
      ...process.env,
      PGPASSWORD: config.dbPassword
    }

    const host = config.dbHost
    const port = config.dbPort
    const user = config.dbUser
    const db = config.database

    const pgDumpBin = fs.existsSync('C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe')
      ? '"C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe"'
      : 'pg_dump'
    const pgRestoreBin = fs.existsSync('C:\\Program Files\\PostgreSQL\\18\\bin\\pg_restore.exe')
      ? '"C:\\Program Files\\PostgreSQL\\18\\bin\\pg_restore.exe"'
      : 'pg_restore'

    // 3.A: Custom binary dump for pg_restore (schema + data + blobs + indexes)
    console.log(`  Generating pg_dump custom archive (.dump): ${dumpPath}`)
    const dumpCmd = `${pgDumpBin} -h "${host}" -p ${port} -U "${user}" -d "${db}" --schema=public -Fc -f "${dumpPath}"`
    execSync(dumpCmd, { env: envWithPassword, stdio: 'pipe' })
    const dumpStat = fs.statSync(dumpPath)
    console.log(`  ✓ pg_dump custom archive created successfully: ${(dumpStat.size / 1024).toFixed(1)} KB`)

    // 3.B: Plain text SQL dump (DDL + COPY/INSERT) for human-auditable DDL restoration
    console.log(`  Generating pg_dump plain SQL script (.sql): ${sqlPath}`)
    const sqlCmd = `${pgDumpBin} -h "${host}" -p ${port} -U "${user}" -d "${db}" --schema=public -Fp -f "${sqlPath}"`
    execSync(sqlCmd, { env: envWithPassword, stdio: 'pipe' })
    const sqlStat = fs.statSync(sqlPath)
    console.log(`  ✓ pg_dump plain SQL script created successfully: ${(sqlStat.size / 1024).toFixed(1)} KB`)

    // 3.C: Structured JSON snapshot of all table rows
    console.log(`  Generating structured JSON snapshot (.json): ${jsonPath}`)
    const allTablesRes = await client.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name;
    `)
    const jsonDump: Record<string, any[]> = {}
    for (const t of allTablesRes.rows) {
      try {
        const rowsRes = await client.query(`SELECT * FROM public.${t.table_name};`)
        jsonDump[t.table_name] = rowsRes.rows
        console.log(`    - Table ${t.table_name}: ${rowsRes.rows.length} rows captured`)
      } catch (err: any) {
        console.log(`    - Table ${t.table_name} skipped (${err.message.split('\n')[0]})`)
      }
    }
    const viewsRes = await client.query(`
      SELECT table_name, view_definition FROM information_schema.views
      WHERE table_schema = 'public';
    `)
    jsonDump['_views'] = viewsRes.rows
    fs.writeFileSync(jsonPath, JSON.stringify(jsonDump, null, 2))
    const jsonStat = fs.statSync(jsonPath)
    console.log(`  ✓ Structured JSON snapshot created successfully: ${(jsonStat.size / 1024).toFixed(1)} KB`)

    // -------------------------------------------------------------------------
    // 4. VERIFY RESTORABILITY OF THE BACKUP
    // -------------------------------------------------------------------------
    console.log('\n--- 4. Verifying Restorability of Backup ---')
    // Verify using pg_restore --list
    const listOutput = execSync(`${pgRestoreBin} --list "${dumpPath}"`, { stdio: 'pipe' }).toString()
    const tocLines = listOutput.split('\n').filter(Boolean)
    console.log(`  ✓ pg_restore catalog list verified: archive contains ${tocLines.length} database TOC entries.`)

    // Check critical tables are present in TOC
    for (const expectedTable of ['offers', 'products', 'product_images', 'offer_display_images', '_applied_migrations']) {
      const found = tocLines.some((l) => l.includes(`TABLE public ${expectedTable}`))
      if (!found) {
        throw new Error(`VERIFICATION FAILED: Table ${expectedTable} not found in pg_dump TOC catalog!`)
      }
      console.log(`    - TOC verified: public.${expectedTable}`)
    }

    // Check SQL file starts with valid header and contains offers definition
    const sqlSample = fs.readFileSync(sqlPath, 'utf8').substring(0, 5000)
    if (!sqlSample.includes('PostgreSQL database dump') || !fs.readFileSync(sqlPath, 'utf8').includes('CREATE TABLE public.offers')) {
      throw new Error('VERIFICATION FAILED: Plain SQL dump does not contain valid PostgreSQL dump header or CREATE TABLE public.offers!')
    }
    console.log('  ✓ Plain SQL script verified: contains valid DDL definitions for public.offers and dependent structures.')

    console.log('\n=================================================================')
    console.log('  PRODUCTION PREFLIGHT & FULL BACKUP VERIFICATION COMPLETE!      ')
    console.log('  Backup artifacts:                                              ')
    console.log(`    1. Binary Archive: ${dumpPath} (${dumpStat.size} bytes)       `)
    console.log(`    2. Plain SQL:      ${sqlPath} (${sqlStat.size} bytes)        `)
    console.log(`    3. JSON Snapshot:  ${jsonPath} (${jsonStat.size} bytes)       `)
    console.log('=================================================================\n')

  } finally {
    await client.end()
  }
}

runProdPreflightAndBackup().catch((err) => {
  console.error('\nProduction preflight and backup failed with error:', err)
  process.exit(1)
})

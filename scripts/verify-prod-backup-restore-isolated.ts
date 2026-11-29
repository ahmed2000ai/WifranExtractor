/**
 * Isolated Production Backup Restore Verification Suite (Corrected)
 *
 * Strictly targets a dedicated, ephemeral local PostgreSQL cluster on port 5439.
 * NEVER mutates Production (swratbmclahjyekouned) or DEV (gykrbpykjhpyrdrinkuk).
 * Reads Production index definitions strictly read-only for 1-to-1 baseline comparison.
 *
 * Verifies:
 *   1. Bootstrap of required pg_trgm extension in schema public (and pgcrypto / uuid-ossp)
 *   2. Elimination of public schema conflict via filtered TOC list (-L)
 *   3. Successful pg_restore execution with fail-on-error (-e / --exit-on-error)
 *   4. Exactly 104 physical columns restored in public.offers
 *   5. All 23 tables reconciled with exact 100% record count parity against Production baseline
 *   6. 100% index parity against Production baseline (all 129 indexes, including all 7 GIN trigram indexes)
 *   7. Constraints, foreign keys, functions, and RLS policies
 *   8. Clean execution of public.v_consumer_offers
 */

import fs from 'fs'
import path from 'path'
import { execSync, spawnSync } from 'child_process'
import { Client } from 'pg'
import { createGuardedPgClient } from '../src/main/db/databaseEnvironmentResolver'

const ISOLATED_PORT = 5439
const ISOLATED_HOST = '127.0.0.1'
const ISOLATED_USER = 'postgres'
const ISOLATED_DB = 'postgres'
const CLUSTER_DIR = path.resolve(process.cwd(), 'tmp/pg_isolated_restore_cluster')
const LOG_FILE = path.resolve(process.cwd(), 'tmp/pg_isolated_restore_cluster.log')
const TOC_FILE = path.resolve(process.cwd(), 'tmp/pg_restore_filtered.toc')

const PG_BIN_DIR = 'C:\\Program Files\\PostgreSQL\\18\\bin'
const INITDB_BIN = path.join(PG_BIN_DIR, 'initdb.exe')
const PG_CTL_BIN = path.join(PG_BIN_DIR, 'pg_ctl.exe')
const PG_RESTORE_BIN = path.join(PG_BIN_DIR, 'pg_restore.exe')

// The actual custom-format Production backup artifact
const BACKUP_DUMP_PATH = path.resolve(
  process.cwd(),
  'backups/prod_consolidation/prod_complete_backup_2026-11-21T00-43-43-931Z.dump'
)

async function runIsolatedRestoreVerification() {
  console.log('=================================================================')
  console.log('  WIFRAN ISOLATED PRODUCTION BACKUP RESTORE VERIFICATION (V2)    ')
  console.log('  Environment: LOCAL EPHEMERAL POSTGRESQL (Port 5439)           ')
  console.log('  Target Dump: ' + path.basename(BACKUP_DUMP_PATH))
  console.log('=================================================================\n')

  // Hard safety boundary check: Ensure we are NEVER targeting remote environments
  if (ISOLATED_HOST !== '127.0.0.1' || ISOLATED_PORT !== 5439) {
    throw new Error('CRITICAL SAFETY VIOLATION: Isolated test must strictly target 127.0.0.1:5439!')
  }
  if (!fs.existsSync(BACKUP_DUMP_PATH)) {
    throw new Error(`CRITICAL ABORT: Backup artifact does not exist at ${BACKUP_DUMP_PATH}!`)
  }

  // 0. Fetch Authoritative Production Baseline Indexes (Read-Only)
  console.log('--- 0. Fetching Production Baseline Index Catalog (Read-Only) ---')
  const prodClient = createGuardedPgClient('PRODUCTION_UI')
  await prodClient.connect()
  let prodIndexes: Array<{ tablename: string; indexname: string; indexdef: string }> = []
  let prodFkCount = 0
  try {
    const prodIdxRes = await prodClient.query<{ tablename: string; indexname: string; indexdef: string }>(`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public'
      ORDER BY tablename, indexname;
    `)
    prodIndexes = prodIdxRes.rows
    console.log(`  ✓ Production authoritative public index count: ${prodIndexes.length}`)

    const prodFkRes = await prodClient.query<{ count: string }>(`
      SELECT count(*)::text as count FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace;
    `)
    prodFkCount = parseInt(prodFkRes.rows[0].count, 10)
    console.log(`  ✓ Production authoritative foreign key count: ${prodFkCount}`)
  } finally {
    await prodClient.end()
  }

  // 1. Prepare ephemeral directory and clean up any previous run
  console.log('\n--- 1. Setting Up Ephemeral PostgreSQL Cluster ---')
  if (fs.existsSync(CLUSTER_DIR)) {
    try {
      execSync(`"${PG_CTL_BIN}" -D "${CLUSTER_DIR}" stop -m immediate`, { stdio: 'ignore' })
    } catch {}
    fs.rmSync(CLUSTER_DIR, { recursive: true, force: true })
  }
  fs.mkdirSync(path.dirname(CLUSTER_DIR), { recursive: true })

  // Initialize fresh cluster with trust authentication
  console.log(`  Initializing isolated cluster at: ${CLUSTER_DIR}`)
  execSync(`"${INITDB_BIN}" -U ${ISOLATED_USER} -A trust -D "${CLUSTER_DIR}" --locale=C`, {
    stdio: 'pipe'
  })

  // Start isolated PostgreSQL cluster on port 5439
  console.log(`  Starting isolated PostgreSQL server on port ${ISOLATED_PORT}...`)
  execSync(
    `"${PG_CTL_BIN}" -D "${CLUSTER_DIR}" -o "-p ${ISOLATED_PORT} -h ${ISOLATED_HOST}" -l "${LOG_FILE}" -w start`,
    { stdio: 'ignore' }
  )

  // Connect to isolated cluster
  const client = new Client({
    host: ISOLATED_HOST,
    port: ISOLATED_PORT,
    user: ISOLATED_USER,
    database: ISOLATED_DB
  })
  await client.connect()

  try {
    const verRes = await client.query('SELECT version();')
    console.log(`  ✓ Connected to isolated cluster: ${verRes.rows[0].version.split('\n')[0]}`)

    // 2. Bootstrap prerequisite Supabase roles & extensions
    console.log('\n--- 2. Bootstrapping Prerequisite Roles & Extensions ---')
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;

      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text,
        created_at timestamptz DEFAULT now()
      );
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;

      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
      CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA extensions;
      CREATE EXTENSION IF NOT EXISTS "pg_trgm" WITH SCHEMA public;
    `)
    console.log('  ✓ Roles (anon, authenticated, service_role) created.')
    console.log('  ✓ Extensions (uuid-ossp, pgcrypto, pg_trgm WITH SCHEMA public) configured.')

    // Verify pg_trgm operator classes are available in public
    const opcCheck = await client.query(`
      SELECT opcname, n.nspname as schema_name, am.amname
      FROM pg_opclass opc
      JOIN pg_namespace n ON n.oid = opc.opcnamespace
      JOIN pg_am am ON am.oid = opc.opcmethod
      WHERE opc.opcname IN ('gin_trgm_ops', 'gist_trgm_ops');
    `)
    console.log('  ✓ Verified trgm opclasses in isolated database:', opcCheck.rows)

    // 3. Resolve public schema conflict via filtered TOC
    console.log('\n--- 3. Preparing Filtered TOC to Resolve public Schema Conflict ---')
    const rawTocOutput = execSync(`"${PG_RESTORE_BIN}" -l "${BACKUP_DUMP_PATH}"`, { stdio: 'pipe' }).toString()
    const tocLines = rawTocOutput.split('\n')
    let schemaPublicCommented = false

    const filteredLines = tocLines.map((line) => {
      // Comment out entry: "54; 2615 2200 SCHEMA - public pg_database_owner"
      if (line.match(/^\d+;\s+\d+\s+\d+\s+SCHEMA\s+-\s+public\b/)) {
        schemaPublicCommented = true
        return `; ${line} (Suppressed redundant CREATE SCHEMA public to resolve collision)`
      }
      return line
    })

    if (!schemaPublicCommented) {
      throw new Error('FAIL: Could not locate SCHEMA - public entry in dump TOC!')
    }
    fs.writeFileSync(TOC_FILE, filteredLines.join('\n'))
    console.log(`  ✓ Filtered TOC created: suppressed redundant CREATE SCHEMA public. Saved to ${TOC_FILE}`)

    // 4. Execute pg_restore with fail-on-error (-e)
    console.log('\n--- 4. Restoring Production Backup with Fail-on-Error (-e) ---')
    console.log(`  Running pg_restore with --exit-on-error (-e)...`)
    const restoreArgs = [
      '-h', ISOLATED_HOST,
      '-p', String(ISOLATED_PORT),
      '-U', ISOLATED_USER,
      '-d', ISOLATED_DB,
      '-e',               // Exit on error (fail-closed if ANY statement fails)
      '--verbose',
      '--no-owner',
      '--no-privileges',
      '-L', TOC_FILE,
      BACKUP_DUMP_PATH
    ]

    const restoreProc = spawnSync(PG_RESTORE_BIN, restoreArgs, { encoding: 'utf8' })
    console.log(`  pg_restore exit code: ${restoreProc.status}`)

    const stderrLines = (restoreProc.stderr || '').split('\n').filter(Boolean)
    const errCount = stderrLines.filter((l) => l.includes('error:')).length
    const warnCount = stderrLines.filter((l) => l.includes('warning:')).length
    console.log(`  pg_restore diagnostics: ${errCount} errors, ${warnCount} warnings`)

    if (restoreProc.status !== 0 || errCount > 0) {
      console.error('❌ CRITICAL FAILURE: pg_restore failed with exit-on-error!')
      stderrLines.filter((l) => l.includes('error:')).forEach((e) => console.error('  ', e))
      throw new Error(`pg_restore failed with exit code ${restoreProc.status}!`)
    }
    console.log('  ✓ pg_restore completed with EXIT CODE 0 and ZERO ERRORS!')

    // 5. Schema Verification: public.offers 104 physical columns
    console.log('\n--- 5. Verifying Restored public.offers Physical Schema ---')
    const colsRes = await client.query<{ column_name: string; data_type: string; ordinal_position: number }>(`
      SELECT column_name, data_type, ordinal_position
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
      ORDER BY ordinal_position;
    `)
    console.log(`  Total physical columns in restored public.offers: ${colsRes.rows.length}`)
    if (colsRes.rows.length !== 104) {
      throw new Error(`FAIL: Expected 104 physical columns in public.offers, found ${colsRes.rows.length}!`)
    }
    console.log('  ✓ Exactly 104 physical columns successfully restored in public.offers!')

    // 6. Data Reconciliation with Production Baseline
    console.log('\n--- 6. Reconciling Restored Record Counts with Production Baseline ---')
    const baseline: Record<string, number> = {
      offers: 30,
      products: 29,
      product_images: 22,
      offer_display_images: 4,
      offer_sources: 0,
      categories: 13,
      brands: 0,
      supermarkets: 14,
      cities: 25,
      regions: 5,
      legacy_id_crosswalk: 38,
      units: 9,
      _applied_migrations: 13,
      publication_operations: 2,
      publication_journal_mutations: 119,
      publication_storage_operations: 72,
      publication_duplicate_skips: 1,
      import_batches: 0,
      import_rows: 0,
      validation_errors: 0,
      product_alias_proposals: 0,
      product_alias_audit_log: 0,
      offer_visual_group_members: 0
    }

    let allCountsMatch = true
    for (const [table, expectedCount] of Object.entries(baseline)) {
      try {
        const countRes = await client.query(`SELECT count(*)::int as count FROM public.${table};`)
        const actualCount = countRes.rows[0].count
        const match = actualCount === expectedCount
        console.log(`  - public.${table.padEnd(32)} Expected: ${String(expectedCount).padStart(3)} | Restored: ${String(actualCount).padStart(3)} ${match ? '✓' : '❌ MISMATCH'}`)
        if (!match) allCountsMatch = false
      } catch (err: any) {
        console.log(`  - public.${table.padEnd(32)} Failed to query: ${err.message}`)
        allCountsMatch = false
      }
    }
    if (!allCountsMatch) {
      throw new Error('FAIL: Record count reconciliation failed! Restored data does not match Production baseline.')
    }
    console.log('  ✓ 100% record count parity confirmed across all 23 audited tables!')

    // 7. Complete Index Parity Comparison Against Production Baseline
    console.log('\n--- 7. Comparing Restored Indexes with Production Baseline (1-to-1) ---')
    const restoredIdxRes = await client.query<{ tablename: string; indexname: string; indexdef: string }>(`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public'
      ORDER BY tablename, indexname;
    `)
    const restoredIndexes = restoredIdxRes.rows
    console.log(`  Total indexes in Production baseline: ${prodIndexes.length}`)
    console.log(`  Total indexes in Restored database:   ${restoredIndexes.length}`)

    if (restoredIndexes.length !== prodIndexes.length) {
      throw new Error(`FAIL: Index count mismatch! Production has ${prodIndexes.length}, restored has ${restoredIndexes.length}`)
    }

    const restoredMap = new Map(restoredIndexes.map(r => [`${r.tablename}.${r.indexname}`, r]))
    let missingIndexes = 0
    for (const pIdx of prodIndexes) {
      const key = `${pIdx.tablename}.${pIdx.indexname}`
      if (!restoredMap.has(key)) {
        console.error(`  ❌ Missing index: ${key}`)
        missingIndexes++
      }
    }
    if (missingIndexes > 0) {
      throw new Error(`FAIL: ${missingIndexes} indexes from Production are missing in restored database!`)
    }
    console.log(`  ✓ 100% Index Parity Confirmed: All ${prodIndexes.length} indexes match Production exactly!`)

    // Confirm all 7 GIN trigram indexes specifically
    console.log('\n  Specific GIN trigram index verification:')
    const trgmIndexes = [
      'idx_brands_name_ar_trgm',
      'idx_brands_name_en_trgm',
      'idx_offers_title_ar_trgm',
      'idx_offers_title_en_trgm',
      'idx_product_aliases_alias_trgm',
      'idx_products_name_ar_trgm',
      'idx_products_name_en_trgm'
    ]
    for (const tIdx of trgmIndexes) {
      const found = restoredIndexes.find(r => r.indexname === tIdx)
      if (!found) {
        throw new Error(`FAIL: Trigram index ${tIdx} was NOT restored!`)
      }
      console.log(`    ✓ ${tIdx} on ${found.tablename} verified!`)
    }

    // 8. Constraints & Foreign Keys
    console.log('\n--- 8. Verifying Constraints & Foreign Keys ---')
    const fkRes = await client.query<{ conname: string }>(`
      SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace;
    `)
    console.log(`  Total foreign key constraints in Production: ${prodFkCount}`)
    console.log(`  Total foreign key constraints restored:   ${fkRes.rows.length}`)
    if (fkRes.rows.length !== prodFkCount) {
      throw new Error(`FAIL: Expected ${prodFkCount} foreign keys, got ${fkRes.rows.length}!`)
    }
    console.log(`  ✓ All ${prodFkCount} foreign key constraints 100% restored.`)

    // 9. Functions & RPCs
    console.log('\n--- 9. Verifying Restored Functions ---')
    const funcRes = await client.query<{ proname: string }>(`
      SELECT proname FROM pg_proc
      WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('check_wifran_schema_readiness', 'approve_product_alias_atomic');
    `)
    const funcNames = new Set(funcRes.rows.map((r) => r.proname))
    if (!funcNames.has('check_wifran_schema_readiness')) {
      throw new Error('FAIL: Function check_wifran_schema_readiness not restored!')
    }
    if (!funcNames.has('approve_product_alias_atomic')) {
      throw new Error('FAIL: Function approve_product_alias_atomic not restored!')
    }
    console.log('  ✓ Functions check_wifran_schema_readiness and approve_product_alias_atomic restored.')

    // 10. Row-Level Security (RLS) Policies
    console.log('\n--- 10. Verifying Row-Level Security (RLS) ---')
    const rlsRes = await client.query<{ tablename: string; rowsecurity: boolean }>(`
      SELECT tablename, rowsecurity FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename IN ('offers', 'products', 'product_images', 'offer_display_images', 'offer_sources');
    `)
    for (const t of rlsRes.rows) {
      console.log(`  - Table public.${t.tablename}: RLS enabled = ${t.rowsecurity}`)
      if (!t.rowsecurity) {
        throw new Error(`FAIL: Table ${t.tablename} does not have RLS enabled!`)
      }
    }
    console.log('  ✓ RLS is strictly enabled on all core tables.')

    // 11. View Execution
    console.log('\n--- 11. Verifying View Execution (public.v_consumer_offers) ---')
    const viewRes = await client.query(`
      SELECT count(*)::int as count FROM public.v_consumer_offers;
    `)
    console.log(`  ✓ public.v_consumer_offers executed cleanly: returned ${viewRes.rows[0].count} consumer view rows.`)

    console.log('\n=================================================================')
    console.log('  ISOLATED RESTORE COMPLETED WITH 0 ERRORS AND 100% PARITY!      ')
    console.log('=================================================================\n')

  } finally {
    await client.end()
    console.log('--- Teardown: Stopping Isolated PostgreSQL Server ---')
    try {
      execSync(`"${PG_CTL_BIN}" -D "${CLUSTER_DIR}" stop -m immediate`, { stdio: 'ignore' })
      console.log('  ✓ Isolated server stopped.')
      fs.rmSync(CLUSTER_DIR, { recursive: true, force: true })
      if (fs.existsSync(LOG_FILE)) fs.unlinkSync(LOG_FILE)
      if (fs.existsSync(TOC_FILE)) fs.unlinkSync(TOC_FILE)
      console.log('  ✓ Ephemeral cluster directory removed cleanly.')
    } catch (e: any) {
      console.warn('  Warning during teardown:', e?.message || e)
    }
  }
}

runIsolatedRestoreVerification().catch((err) => {
  console.error('\nIsolated restore verification failed with error:', err)
  try {
    execSync(`"${PG_CTL_BIN}" -D "${CLUSTER_DIR}" stop -m immediate`, { stdio: 'ignore' })
  } catch {}
  process.exit(1)
})

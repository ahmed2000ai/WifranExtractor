import fs from 'fs'
import path from 'path'
import {
  createGuardedPgClient,
  PRODUCTION_PROJECT_REF,
  resolveDatabaseConfig
} from '../src/main/db/databaseEnvironmentResolver'
import { assessSchemaCompatibility } from '../src/main/db/schemaCompatibilityService'

async function assertRoleDenied(
  client: ReturnType<typeof createGuardedPgClient>,
  roleName: 'anon' | 'authenticated',
  tableName: string
): Promise<string> {
  await client.query('BEGIN')
  await client.query(`SET LOCAL ROLE ${roleName}`)
  try {
    await client.query(`SELECT COUNT(*) FROM ${tableName}`)
    throw new Error(`SECURITY FAILURE: Role ${roleName} was NOT denied SELECT on ${tableName}!`)
  } catch (err: any) {
    if (err?.code !== '42501') {
      throw new Error(
        `Unexpected error for ${roleName} on ${tableName}: code=${err?.code || 'none'} msg=${err?.message || err}`
      )
    }
    return err.code
  } finally {
    await client.query('ROLLBACK')
  }
}

async function main() {
  const cfg = resolveDatabaseConfig('PRODUCTION_UI')
  if (cfg.projectRef !== PRODUCTION_PROJECT_REF) {
    throw new Error(`SAFETY ABORT: Expected PROD projectRef=${PRODUCTION_PROJECT_REF}, got ${cfg.projectRef}`)
  }
  console.log(`[021-PROD] Target verified: ${cfg.projectRef} (${cfg.dbHost}:${cfg.dbPort})`)

  const client = createGuardedPgClient('PRODUCTION_UI')
  await client.connect()

  try {
    // 1. Capture pre-migration Production backup
    const backupDir = path.resolve(process.cwd(), 'backups')
    fs.mkdirSync(backupDir, { recursive: true })
    const backupTables = [
      '_applied_migrations',
      'supermarkets',
      'products',
      'offers',
      'offer_sources',
      'product_images',
      'offer_display_images',
      'categories',
      'brands',
      'brand_aliases',
      'cities',
      'regions',
      'publication_operations',
      'publication_journal_mutations',
      'publication_duplicate_skips',
      'publication_storage_operations'
    ]
    const dump: Record<string, any> = {
      capturedAt: new Date().toISOString(),
      projectRef: cfg.projectRef,
      tables: {}
    }
    for (const t of backupTables) {
      try {
        const r = await client.query(`SELECT * FROM public.${t}`)
        dump.tables[t] = r.rows
      } catch (err: any) {
        dump.tables[t] = { skipped: err?.message || String(err) }
      }
    }
    dump.viewsBefore = (
      await client.query(
        `SELECT table_name, view_definition FROM information_schema.views WHERE table_schema = 'public'`
      )
    ).rows

    const backupFile = path.join(
      backupDir,
      `prod_021_pre_migration_${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    )
    fs.writeFileSync(backupFile, JSON.stringify(dump, null, 2), 'utf8')
    const backupSize = fs.statSync(backupFile).size
    if (backupSize <= 100) {
      throw new Error(`Backup file unexpectedly small (${backupSize} bytes)`)
    }
    console.log(`[021-PROD] Pre-migration backup saved: ${backupFile} (${backupSize} bytes)`)

    // 2. Capture pre-migration baseline
    const migRes = await client.query<{ id: string; applied_at: string }>(
      `SELECT id, applied_at FROM public._applied_migrations ORDER BY applied_at ASC`
    )
    console.log(`[021-PROD] Applied migrations before (${migRes.rows.length}):`, migRes.rows.map((r) => r.id).join(', '))

    const countsBefore = (
      await client.query<any>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.offers) AS offers,
           (SELECT COUNT(*)::int FROM public.products) AS products,
           (SELECT COUNT(*)::int FROM public.offer_sources) AS offer_sources`
      )
    ).rows[0]
    console.log('[021-PROD] Record counts before:', countsBefore)

    const viewColsBefore = (
      await client.query(
        `SELECT ordinal_position, column_name, data_type, udt_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
         ORDER BY ordinal_position`
      )
    ).rows
    console.log(`[021-PROD] v_consumer_offers columns before: ${viewColsBefore.length}`)

    const viewGrantsBefore = (
      await client.query(
        `SELECT grantee, privilege_type
         FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
         ORDER BY grantee, privilege_type`
      )
    ).rows

    const rpcBefore = (
      await client.query<{ def: string }>(
        `SELECT pg_get_functiondef(p.oid) AS def
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'get_consumer_offers_for_shopping_date'`
      )
    ).rows[0]?.def

    // 3. Apply Migration 021 and register in _applied_migrations
    const sql021 = fs.readFileSync(
      path.resolve(process.cwd(), 'project-knowledge/wifran_docs/021_wifran_grocery_only_unit_pricing.sql'),
      'utf8'
    )
    await client.query(sql021)
    await client.query(
      `INSERT INTO public._applied_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['021_wifran_grocery_only_unit_pricing.sql']
    )
    console.log('[021-PROD] Migration 021 applied and registered in public._applied_migrations.')

    // 4. Verify post-migration parity & non-modification of existing rows
    const countsAfter = (
      await client.query<any>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.offers) AS offers,
           (SELECT COUNT(*)::int FROM public.products) AS products,
           (SELECT COUNT(*)::int FROM public.offer_sources) AS offer_sources`
      )
    ).rows[0]
    if (JSON.stringify(countsAfter) !== JSON.stringify(countsBefore)) {
      throw new Error(`Row counts changed unexpectedly! before=${JSON.stringify(countsBefore)} after=${JSON.stringify(countsAfter)}`)
    }
    console.log('[021-PROD] Record counts after (unchanged):', countsAfter)

    const viewColsAfter = (
      await client.query(
        `SELECT ordinal_position, column_name, data_type, udt_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
         ORDER BY ordinal_position`
      )
    ).rows
    if (JSON.stringify(viewColsAfter) !== JSON.stringify(viewColsBefore)) {
      throw new Error('v_consumer_offers column schema changed unexpectedly!')
    }
    console.log(`[021-PROD] Verified all ${viewColsAfter.length} v_consumer_offers columns match before/after.`)

    const rpcAfter = (
      await client.query<{ def: string }>(
        `SELECT pg_get_functiondef(p.oid) AS def
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'get_consumer_offers_for_shopping_date'`
      )
    ).rows[0]?.def
    if (rpcAfter !== rpcBefore) {
      throw new Error('get_consumer_offers_for_shopping_date definition changed unexpectedly!')
    }
    console.log('[021-PROD] Verified get_consumer_offers_for_shopping_date is 100% preserved.')

    const viewGrantsAfter = (
      await client.query(
        `SELECT grantee, privilege_type
         FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
         ORDER BY grantee, privilege_type`
      )
    ).rows
    if (JSON.stringify(viewGrantsAfter) !== JSON.stringify(viewGrantsBefore)) {
      console.log('[021-PROD] Grants diff:', { before: viewGrantsBefore, after: viewGrantsAfter })
    } else {
      console.log('[021-PROD] View grants 100% preserved.')
    }

    // 5. Schema compatibility check
    const compat = await assessSchemaCompatibility({
      context: 'PRODUCTION_UI',
      pgClient: client
    })
    if (!compat.compatible) {
      throw new Error(`Schema compatibility failed: ${JSON.stringify(compat.blockingReasons)}`)
    }
    console.log('[021-PROD] assessSchemaCompatibility: compatible=true')

    // 6. Verify grocery vs non-grocery/unknown function behavior & consumer view
    const fnGrocery = (
      await client.query(
        `SELECT unit_price::float8 AS up, comparison_unit_price::float8 AS cp, comparison_denominator_basis AS basis, is_price_suppressed, suppression_reason
         FROM public.compute_authoritative_offer_unit_pricing(12.95, 'each', 'piece', 1, 1.5, 'l', 1.5, 'l', true, 'single_item', NULL, NULL, NULL, 'grocery')`
      )
    ).rows[0]
    const fnAppliance = (
      await client.query(
        `SELECT unit_price, comparison_unit_price, comparison_denominator_basis AS basis, is_price_suppressed, suppression_reason
         FROM public.compute_authoritative_offer_unit_pricing(59, 'each', 'piece', 1, 1.5, 'l', 1.5, 'l', true, 'single_item', NULL, NULL, NULL, 'appliance')`
      )
    ).rows[0]
    const fnUnknown = (
      await client.query(
        `SELECT unit_price, comparison_unit_price, comparison_denominator_basis AS basis, is_price_suppressed, suppression_reason
         FROM public.compute_authoritative_offer_unit_pricing(59, 'each', 'piece', 1, 1.5, 'l', 1.5, 'l', true, 'single_item', NULL, NULL, NULL, 'unknown')`
      )
    ).rows[0]
    console.log('[021-PROD] Pricing checks:', { fnGrocery, fnAppliance, fnUnknown })

    // 7. Independent role-privilege verification (42501 insufficient_privilege on protected base tables & journals)
    for (const roleName of ['anon', 'authenticated'] as const) {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE ${roleName}`)
      const vCnt = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.v_consumer_offers`)).rows[0].cnt
      const rCnt = (
        await client.query(
          `SELECT COUNT(*)::int AS cnt FROM public.get_consumer_offers_for_shopping_date('2026-11-28'::date, NULL, NULL)`
        )
      ).rows[0].cnt
      await client.query('ROLLBACK')

      const errOffers = await assertRoleDenied(client, roleName, 'public.offers')
      const errPubOps = await assertRoleDenied(client, roleName, 'public.publication_operations')
      const errJournal = await assertRoleDenied(client, roleName, 'public.publication_journal_mutations')

      console.log(`[021-PROD] Role ${roleName}:`, {
        vCnt,
        rCnt,
        errOffers,
        errPubOps,
        errJournal
      })
    }

    console.log('[021-PROD] PRODUCTION MIGRATION 021 & VERIFICATION PASSED.')
  } finally {
    await client.end()
  }
}

main().catch((err) => {
  console.error('[021-PROD] FAILED:', err)
  process.exit(1)
})

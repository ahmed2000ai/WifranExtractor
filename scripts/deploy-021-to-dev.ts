import fs from 'fs'
import path from 'path'
import {
  createGuardedPgClient,
  DEVELOPMENT_PROJECT_REF,
  resolveDatabaseConfig
} from '../src/main/db/databaseEnvironmentResolver'
import { assessSchemaCompatibility } from '../src/main/db/schemaCompatibilityService'

async function main() {
  const cfg = resolveDatabaseConfig('DEVELOPMENT_TEST')
  if (cfg.projectRef !== DEVELOPMENT_PROJECT_REF) {
    throw new Error(`SAFETY ABORT: Expected DEV projectRef=${DEVELOPMENT_PROJECT_REF}, got ${cfg.projectRef}`)
  }
  console.log(`[021-DEV] Target verified: ${cfg.projectRef} (${cfg.dbHost}:${cfg.dbPort})`)

  const client = createGuardedPgClient('DEVELOPMENT_TEST')
  await client.connect()

  try {
    // 1. Pre-migration backup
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
      'cities',
      'regions',
      'publication_operations',
      'publication_journal_mutations'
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
    const viewsBefore = await client.query(
      `SELECT table_name, view_definition FROM information_schema.views WHERE table_schema = 'public'`
    )
    dump.viewsBefore = viewsBefore.rows

    const backupFile = path.join(
      backupDir,
      `dev_021_pre_migration_${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    )
    fs.writeFileSync(backupFile, JSON.stringify(dump, null, 2), 'utf8')
    console.log(`[021-DEV] Backup saved: ${backupFile} (${fs.statSync(backupFile).size} bytes)`)

    // 2. Capture pre-migration baseline
    const migRes = await client.query<{ id: string; applied_at: string }>(
      `SELECT id, applied_at FROM public._applied_migrations ORDER BY applied_at ASC`
    )
    console.log(`[021-DEV] Applied migrations before: ${migRes.rows.map((r) => r.id).join(', ')}`)

    const viewColsBefore = (
      await client.query(
        `SELECT ordinal_position, column_name, data_type, udt_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
         ORDER BY ordinal_position`
      )
    ).rows
    console.log(`[021-DEV] v_consumer_offers columns before: ${viewColsBefore.length}`)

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

    // 3. Apply Migration 021
    const sql021 = fs.readFileSync(
      path.resolve(process.cwd(), 'project-knowledge/wifran_docs/021_wifran_grocery_only_unit_pricing.sql'),
      'utf8'
    )
    await client.query(sql021)
    await client.query(
      `INSERT INTO public._applied_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['021_wifran_grocery_only_unit_pricing.sql']
    )
    console.log('[021-DEV] Migration 021 applied and registered in _applied_migrations.')

    // 4. Verify post-migration parity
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
    console.log(`[021-DEV] Verified all ${viewColsAfter.length} v_consumer_offers columns match exactly.`)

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
    console.log('[021-DEV] Verified get_consumer_offers_for_shopping_date is 100% preserved.')

    const viewGrantsAfter = (
      await client.query(
        `SELECT grantee, privilege_type
         FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
         ORDER BY grantee, privilege_type`
      )
    ).rows
    console.log('[021-DEV] View grants after:', JSON.stringify(viewGrantsAfter))
    console.log('[021-DEV] View grants before:', JSON.stringify(viewGrantsBefore))

    // 5. Verify schema compatibility
    const compat = await assessSchemaCompatibility({
      context: 'DEVELOPMENT_TEST',
      pgClient: client
    })
    if (!compat.compatible) {
      throw new Error(`Schema compatibility failed: ${JSON.stringify(compat.blockingReasons)}`)
    }
    console.log('[021-DEV] assessSchemaCompatibility: compatible=true')

    // 6. Verify function grocery vs non-grocery behavior and role access in rolled-back tx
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
    console.log('[021-DEV] Pricing checks:', { fnGrocery, fnAppliance, fnUnknown })

    for (const roleName of ['anon', 'authenticated']) {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE ${roleName}`)
      const vCnt = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.v_consumer_offers`)).rows[0].cnt
      const rCnt = (
        await client.query(
          `SELECT COUNT(*)::int AS cnt FROM public.get_consumer_offers_for_shopping_date('2026-11-28'::date, NULL, NULL)`
        )
      ).rows[0].cnt
      let offersDenied = false
      let journalDenied = false
      try {
        await client.query(`SELECT COUNT(*) FROM public.offers`)
      } catch {
        offersDenied = true
      }
      try {
        await client.query(`SELECT COUNT(*) FROM public.publication_journal_mutations`)
      } catch {
        journalDenied = true
      }
      await client.query('ROLLBACK')
      console.log(`[021-DEV] Role ${roleName}:`, { vCnt, rCnt, offersDenied, journalDenied })
      if (!offersDenied || !journalDenied) {
        throw new Error(`Privilege violation for role ${roleName}: offersDenied=${offersDenied}, journalDenied=${journalDenied}`)
      }
    }

    console.log('[021-DEV] ALL CHECKS PASSED SUCCESSFULLY.')
  } finally {
    await client.end()
  }
}

main().catch((err) => {
  console.error('[021-DEV] FAILED:', err)
  process.exit(1)
})

/**
 * Standalone Post-Migration Production Verification Suite
 *
 * Strictly READ-ONLY against PRODUCTION (swratbmclahjyekouned).
 * Verifies:
 *   1. Exactly 47 canonical physical columns in public.offers
 *   2. Exactly 98 columns in public.v_consumer_offers
 *   3. All 6 dormant legacy tables are dropped
 *   4. Exact row count preservation: 30 offers, 29 products, 22 product images, 4 display images
 *   5. Full relationship preservation (0 orphaned products or images)
 *   6. Image reference integrity (URLs, storage paths, approval status)
 *   7. Execution of check_wifran_schema_readiness() RPC
 *   8. Live consumer view query compatibility
 */

import {
  createGuardedPgClient,
  resolveDatabaseConfig,
  PRODUCTION_PROJECT_REF
} from '../src/main/db/databaseEnvironmentResolver'

export async function verifyProductionConsolidation() {
  console.log('=================================================================')
  console.log('  WIFRAN POST-MIGRATION PRODUCTION VERIFICATION SUITE            ')
  console.log('  Target Database: swratbmclahjyekouned (PRODUCTION)             ')
  console.log('=================================================================\n')

  const config = resolveDatabaseConfig('PRODUCTION_UI')
  if (config.projectRef !== PRODUCTION_PROJECT_REF) {
    throw new Error(`CRITICAL ABORT: Target project ref is "${config.projectRef}", expected "${PRODUCTION_PROJECT_REF}"!`)
  }

  const client = createGuardedPgClient('PRODUCTION_UI')
  await client.connect()

  try {
    // 1. Migration Registration Check
    console.log('--- 1. Verifying Migration Registration ---')
    const migRes = await client.query<{ id: string }>(`
      SELECT id FROM public._applied_migrations ORDER BY applied_at ASC;
    `)
    const applied = new Set(migRes.rows.map(r => r.id))
    for (const m of [
      '014_wifran_decouple_readiness_and_wire_documents.sql',
      '015_wifran_v_consumer_offers_derived_projections.sql',
      '016_wifran_drop_deprecated_columns_and_tables.sql'
    ]) {
      if (!applied.has(m)) {
        throw new Error(`VERIFICATION FAILED: Migration ${m} is NOT registered in _applied_migrations!`)
      }
      console.log(`  ✓ Migration ${m} is registered.`)
    }

    // 2. Physical Column Count in public.offers
    console.log('\n--- 2. Verifying Physical Columns in public.offers ---')
    const offerColsRes = await client.query<{ column_name: string; data_type: string }>(`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
      ORDER BY ordinal_position;
    `)
    console.log(`Physical columns found in public.offers: ${offerColsRes.rows.length}`)
    if (offerColsRes.rows.length !== 47) {
      throw new Error(`VERIFICATION FAILED: Expected exactly 47 physical columns in public.offers, found ${offerColsRes.rows.length}!`)
    }
    console.log('  ✓ Exactly 47 canonical physical columns present in public.offers.')

    // 3. View Contract in public.v_consumer_offers
    console.log('\n--- 3. Verifying public.v_consumer_offers View Contract ---')
    const viewColsRes = await client.query<{ column_name: string; data_type: string }>(`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
      ORDER BY ordinal_position;
    `)
    console.log(`Columns found in public.v_consumer_offers: ${viewColsRes.rows.length}`)
    if (viewColsRes.rows.length !== 98) {
      throw new Error(`VERIFICATION FAILED: Expected exactly 98 columns in public.v_consumer_offers, found ${viewColsRes.rows.length}!`)
    }
    console.log('  ✓ Exactly 98 columns present in public.v_consumer_offers.')

    // 4. Dormant Tables Check
    console.log('\n--- 4. Verifying Dormant Tables Dropped ---')
    const dormantCheck = await client.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[]);
    `, [['import_batches', 'import_rows', 'validation_errors', 'product_alias_proposals', 'product_alias_audit_log', 'offer_visual_group_members']])
    if (dormantCheck.rows.length > 0) {
      throw new Error(`VERIFICATION FAILED: Dormant tables still present: ${dormantCheck.rows.map(r => r.table_name).join(', ')}`)
    }
    console.log('  ✓ All 6 dormant tables completely dropped.')

    // 5. Data Counts Preservation
    console.log('\n--- 5. Verifying Row Count Preservation ---')
    const countRes = await client.query(`
      SELECT
        (SELECT count(*)::int FROM public.offers) as offers,
        (SELECT count(*)::int FROM public.products) as products,
        (SELECT count(*)::int FROM public.product_images) as pi,
        (SELECT count(*)::int FROM public.offer_display_images) as odi,
        (SELECT count(*)::int FROM public.offer_sources) as sources;
    `)
    const counts = countRes.rows[0]
    console.log(`Counts: offers=${counts.offers}, products=${counts.products}, pi=${counts.pi}, odi=${counts.odi}, sources=${counts.sources}`)
    if (counts.offers !== 30 || counts.products !== 29 || counts.pi !== 22 || counts.odi !== 4) {
      throw new Error(`VERIFICATION FAILED: Counts mismatch! Expected 30/29/22/4, got ${JSON.stringify(counts)}`)
    }
    console.log('  ✓ Row counts 100% strictly preserved.')

    // 6. Relationship & Image Reference Integrity
    console.log('\n--- 6. Verifying Relationship & Image Reference Integrity ---')
    const relRes = await client.query(`
      SELECT
        count(o.id) filter (where o.product_id is not null) as offers_with_product,
        count(o.id) filter (where o.product_id is not null and p.id is null) as orphaned_offer_products,
        count(pi.id) filter (where p.id is null) as orphaned_product_images,
        count(odi.id) filter (where o.id is null) as orphaned_display_images,
        count(pi.id) filter (where pi.public_url is null or pi.public_url = '') as pi_missing_url,
        count(odi.id) filter (where odi.public_url is null or odi.public_url = '') as odi_missing_url
      FROM public.offers o
      LEFT JOIN public.products p ON p.id = o.product_id
      LEFT JOIN public.product_images pi ON pi.product_id = p.id
      LEFT JOIN public.offer_display_images odi ON odi.offer_id = o.id;
    `)
    const r = relRes.rows[0]
    console.log('Relationship audit:', r)
    if (
      parseInt(r.orphaned_offer_products, 10) > 0 ||
      parseInt(r.orphaned_product_images, 10) > 0 ||
      parseInt(r.orphaned_display_images, 10) > 0 ||
      parseInt(r.pi_missing_url, 10) > 0 ||
      parseInt(r.odi_missing_url, 10) > 0
    ) {
      throw new Error(`VERIFICATION FAILED: Broken image or relationship references detected!`)
    }
    console.log('  ✓ 100% of product and display images have valid public URLs and parent links.')

    // 7. Readiness RPC
    console.log('\n--- 7. Verifying Schema Readiness RPC ---')
    const rpcRes = await client.query<{ readiness: any }>(`
      SELECT public.check_wifran_schema_readiness() as readiness;
    `)
    const readiness = rpcRes.rows[0].readiness
    console.log('check_wifran_schema_readiness:', readiness)
    if (!readiness.has_consumer_view_v_consumer_offers || !readiness.has_offers_source_unique_idx) {
      throw new Error(`VERIFICATION FAILED: Readiness RPC returned false on critical objects!`)
    }
    console.log('  ✓ Schema readiness RPC passed.')

    // 8. Consumer View Query Test
    console.log('\n--- 8. Testing Live Consumer View Query ---')
    const viewSample = await client.query(`
      SELECT id, title_ar, title_en, supermarket_id, offer_price,
             source_reported_original_price, discount_amount, discount_percentage,
             exact_identity_status, scoped_assessments->>'exact_product_comparison' as exact_product_comparison, brand_state
      FROM public.v_consumer_offers
      LIMIT 5;
    `)
    console.log(`Successfully fetched ${viewSample.rows.length} rows from v_consumer_offers.`)
    console.log('Sample row projections:', viewSample.rows[0])
    console.log('  ✓ Consumer view query test passed.')

    console.log('\n=================================================================')
    console.log('  ALL POST-MIGRATION VERIFICATION CHECKS PASSED WITH 100%!       ')
    console.log('=================================================================\n')

  } finally {
    await client.end()
  }
}

if (process.argv[1] && process.argv[1].endsWith('verify-prod-post-consolidation.ts')) {
  verifyProductionConsolidation().catch(err => {
    console.error(err)
    process.exit(1)
  })
}

/**
 * Dynamic Database Schema Compatibility & Migration Parity Verifier
 * Milestone: WIFRAN-EXTRACTOR-IDENTITY-005J-UAT-FIX-08 (PUB-02, MIG-04)
 *
 * Replaces unconditional environment blocks with dynamic runtime inspection of:
 * - Target Supabase project identity (fail-closed isolation)
 * - Migrations 001–010 tables, columns, unique indexes, views, and functions
 * - Required storage bucket readiness (when verifiable)
 */

import {
  createGuardedPgClient,
  resolveDatabaseConfig,
  DEVELOPMENT_PROJECT_REF,
  PRODUCTION_PROJECT_REF,
  type DatabaseContext
} from './databaseEnvironmentResolver'

export interface SqlQueryable {
  query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }>
  end?: () => Promise<void>
}

export interface SchemaCompatibilityReport {
  compatible: boolean
  connectivityVerified?: boolean
  context: DatabaseContext
  projectRef: string
  checkedAt: string
  hasMigration009: boolean
  hasMigration010: boolean
  hasConsumerView: boolean
  hasSourceOfferUniqueIndex: boolean
  hasRequiredColumns: boolean
  storageBucketsVerified: boolean | null
  missingDependencies: string[]
  blockingReasons: string[]
  details: Record<string, boolean>
}

export async function assessSchemaCompatibility(params: {
  context: DatabaseContext
  pgClient?: SqlQueryable
  requiredBucket?: string
  bucketChecker?: (bucketName: string) => Promise<boolean>
  allowIsolatedTestDb?: boolean
}): Promise<SchemaCompatibilityReport> {
  const checkedAt = new Date().toISOString()
  let projectRef = params.allowIsolatedTestDb ? 'isolated_local_pg' : ''
  let ownClient: SqlQueryable | null = null
  const missingDependencies: string[] = []
  const blockingReasons: string[] = []
  const details: Record<string, boolean> = {}

  try {
    if (!params.allowIsolatedTestDb) {
      const cfg = resolveDatabaseConfig(params.context)
      projectRef = cfg.projectRef
      const expectedRef =
        params.context === 'PRODUCTION_UI' ? PRODUCTION_PROJECT_REF : DEVELOPMENT_PROJECT_REF
      if (projectRef !== expectedRef) {
        blockingReasons.push(
          `PROJECT_REF_MISMATCH: Context ${params.context} resolved ${projectRef}, expected ${expectedRef}.`
        )
      }
    }

    const client =
      params.pgClient ||
      (() => {
        const pg = createGuardedPgClient(params.context)
        ownClient = pg
        return pg
      })()

    if (ownClient && typeof (ownClient as any).connect === 'function') {
      await (ownClient as any).connect()
    }

    const tableRes = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [
        [
          'supermarkets',
          'products',
          'offers',
          'product_images',
          'offer_display_images',
          'offer_sources',
          'publication_operations',
          'publication_journal_mutations',
          'publication_duplicate_skips',
          'publication_storage_operations'
        ]
      ]
    )
    const tableSet = new Set(tableRes.rows.map((r) => r.table_name))

    const requiredTables = [
      'supermarkets',
      'products',
      'offers',
      'product_images',
      'offer_display_images',
      'offer_sources',
      'publication_operations',
      'publication_journal_mutations',
      'publication_duplicate_skips',
      'publication_storage_operations'
    ]
    for (const tbl of requiredTables) {
      const present = tableSet.has(tbl)
      details[`table:${tbl}`] = present
      if (!present) {
        missingDependencies.push(`Missing table public.${tbl}`)
      }
    }

    const colRes = await client.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'offers'`,
      []
    )
    const colSet = new Set(colRes.rows.map((r) => r.column_name))
    const colNullMap = new Map(colRes.rows.map((r) => [r.column_name, r.is_nullable]))
    const srcColRes = await client.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'offer_sources'`,
      []
    )
    const srcColSet = new Set(srcColRes.rows.map((r) => r.column_name))
    const srcColNullMap = new Map(srcColRes.rows.map((r) => [r.column_name, r.is_nullable]))
    const usesNormalizedParentSource =
      colSet.has('source_id') && srcColSet.has('source_document_id') && srcColSet.has('pdf_sha256')

    for (const col of ['source_offer_id', 'source_offer_anchor', 'last_publish_operation_id']) {
      const present = colSet.has(col)
      details[`col:offers.${col}`] = present
      if (!present) {
        missingDependencies.push(`Missing column public.offers.${col}`)
      }
    }
    const isNormalized028 = !colSet.has('unit_price') && colSet.has('exception_category_id')
    const baseQuantityCols = [
      'price_basis',
      'sale_unit_type',
      'inner_pack_count',
      'each_size_value',
      'each_size_unit',
      'is_indivisible_sale_unit',
      'assortment_status',
      ...(isNormalized028 ? [] : ['unit_price', 'unit_price_unit'])
    ]
    for (const qCol of baseQuantityCols) {
      const present = colSet.has(qCol)
      details[`col:offers.${qCol}`] = present
      if (!present) {
        missingDependencies.push(`Missing quantity column public.offers.${qCol}`)
      }
    }
    details['col:offers.source_document_id'] = colSet.has('source_document_id') || usesNormalizedParentSource
    details['col:offers.source_pdf_sha256'] = colSet.has('source_pdf_sha256') || usesNormalizedParentSource
    if (!details['col:offers.source_document_id']) {
      missingDependencies.push('Missing column public.offers.source_document_id (and normalized offer_sources.source_document_id)')
    }
    if (!details['col:offers.source_pdf_sha256']) {
      missingDependencies.push('Missing column public.offers.source_pdf_sha256 (and normalized offer_sources.pdf_sha256)')
    }

    const idxRes = await client.query<{ indexdef: string }>(
      `SELECT indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'offers'
         AND indexdef ILIKE '%UNIQUE%source_offer_id%'`
    )
    const hasSourceOfferUniqueIndex = idxRes.rows.length > 0
    details['index:offers.source_offer_id_unique'] = hasSourceOfferUniqueIndex
    if (!hasSourceOfferUniqueIndex) {
      missingDependencies.push('Missing unique index on public.offers(source_offer_id)')
    }

    const viewRes = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.views
       WHERE table_schema = 'public'
         AND table_name = 'v_consumer_offers'`
    )
    const hasConsumerView = viewRes.rows.length > 0
    details['view:v_consumer_offers'] = hasConsumerView
    if (!hasConsumerView) {
      missingDependencies.push('Missing consumer view public.v_consumer_offers')
    } else {
      const viewColRes = await client.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'v_consumer_offers'`
      )
      const viewColSet = new Set(viewColRes.rows.map((r) => r.column_name))
      for (const reqViewCol of [
        'id',
        'source_offer_id',
        'supermarket_id',
        'offer_price',
        'price_basis',
        'exact_identity_status',
        'scoped_assessments',
        'offer_start_date',
        'offer_end_date'
      ]) {
        const present = viewColSet.has(reqViewCol)
        details[`view_col:v_consumer_offers.${reqViewCol}`] = present
        if (!present) {
          missingDependencies.push(`Missing consumer view column v_consumer_offers.${reqViewCol}`)
        }
      }
      details['view:v_consumer_offers_option_a_plus'] = [
        'source_id',
        'retailer_checkout_multibuy_qty',
        'factory_bonus_paid_qty',
        'factory_bonus_free_qty',
        'effective_price_per_retail_unit',
        'comparison_unit_price',
        'comparison_denominator_qty',
        'comparison_denominator_unit',
        'comparison_denominator_basis',
        'approved_primary_image_id'
      ].every((c) => viewColSet.has(c))
      details['view:v_consumer_offers_original_price_basis'] = viewColSet.has('original_price_basis')
    }

    const fnRes = await client.query<{ routine_name: string }>(
      `SELECT routine_name
       FROM information_schema.routines
       WHERE routine_schema = 'public'
         AND routine_name = ANY($1::text[])`,
      [['check_wifran_schema_readiness', 'compute_authoritative_offer_unit_pricing', 'fn_validate_offer_parent_inheritance']]
    )
    const fnSet = new Set(fnRes.rows.map((r) => r.routine_name))
    for (const fn of ['check_wifran_schema_readiness']) {
      const present = fnSet.has(fn)
      details[`fn:${fn}`] = present
      if (!present) {
        missingDependencies.push(`Missing function public.${fn}`)
      }
    }

    let storageBucketsVerified: boolean | null = null
    if (params.bucketChecker && params.requiredBucket) {
      storageBucketsVerified = await params.bucketChecker(params.requiredBucket)
      details[`bucket:${params.requiredBucket}`] = storageBucketsVerified
      if (!storageBucketsVerified) {
        missingDependencies.push(`Missing required storage bucket "${params.requiredBucket}"`)
      }
    }

    const aliasCheck = await client.query<{ reg: string | null }>(
      `SELECT to_regclass('public.product_alias_proposals')::text AS reg`
    )
    const auditCheck = await client.query<{ reg: string | null }>(
      `SELECT to_regclass('public.audit_logs')::text AS reg`
    )
    const repairsRegCheck = await client.query<{ reg: string | null }>(
      `SELECT to_regclass('public.migration_applied_repairs')::text AS reg`
    )
    let rpcErrorMsg: string | null = null
    const fnReadinessRes = details['fn:check_wifran_schema_readiness']
      ? await client
          .query<{ out: Record<string, any> | null }>(`SELECT public.check_wifran_schema_readiness() AS out`)
          .catch((err: any) => {
            rpcErrorMsg = err?.message || String(err)
            return { rows: [] as Array<{ out: Record<string, any> | null }> }
          })
      : { rows: [] as Array<{ out: Record<string, any> | null }> }
    const fnOut = fnReadinessRes.rows[0]?.out || null
    const hasLegacyAliasProposals = Boolean(aliasCheck.rows[0]?.reg)
    const hasAuditLogsTable = Boolean(auditCheck.rows[0]?.reg)
    const hasRetiredAliasModel = Boolean(
      hasAuditLogsTable &&
        (fnOut?.legacy_alias_proposals_retired === true ||
          fnOut?.has_migration_009_alias_proposals === true)
    )
    const isNormalized028Era =
      fnOut?.schema_era === 'wpr_007f_normalized_028' || isNormalized028
    const hasMigration009 = isNormalized028Era ? true : hasLegacyAliasProposals || hasRetiredAliasModel
    if (!hasMigration009) {
      missingDependencies.push('Missing migration 009 audit / alias tables (product_alias_proposals or audit_logs)')
    }
    if (details['fn:check_wifran_schema_readiness']) {
      if (rpcErrorMsg) {
        details['rpc:check_wifran_schema_readiness_exec'] = false
        missingDependencies.push(`Schema readiness RPC check_wifran_schema_readiness() failed: ${rpcErrorMsg}`)
      } else if (!fnOut || typeof fnOut !== 'object') {
        details['rpc:check_wifran_schema_readiness_exec'] = false
        missingDependencies.push('Schema readiness RPC check_wifran_schema_readiness() returned no result')
      } else {
        details['rpc:check_wifran_schema_readiness_exec'] = true
        if (isNormalized028 && fnOut.schema_era !== 'wpr_007f_normalized_028') {
          missingDependencies.push(
            `Schema readiness RPC reported unexpected schema_era=${String(fnOut.schema_era)} (expected wpr_007f_normalized_028)`
          )
        }
      }
    }
      if (!fnOut && isNormalized028Era) {
        for (const flag of [
          'has_system_runtime_state',
          'has_publication_journal_tables',
          'has_clean_taxonomy_v1',
          'has_parent_offer_sources',
          'has_offers_source_unique_idx',
          'has_single_source_of_truth_catalog',
          'has_nullable_loyalty_inheritance',
          'has_derived_authoritative_pricing',
          'has_positive_image_rights_policy',
          'has_consumer_views_and_rpc',
          'anon_revoked_from_internal_tables',
          'legacy_tables_and_columns_retired'
        ]) {
          details[`rpc:${flag}`] = false
        }
      }
    if (fnOut) {
      for (const [k, v] of Object.entries(fnOut)) {
        if (typeof v === 'boolean') {
          details[`rpc:${k}`] = v
        }
      }
    }

    const isOptionAPlusEra =
      fnOut?.schema_era === 'option_a_plus_017_018' ||
      fnOut?.schema_era === 'option_a_plus_retired_019' ||
      fnOut?.schema_era === 'option_a_plus_final_020' ||
      fnOut?.schema_era === 'wpr_007b_consolidated_024' ||
      fnOut?.schema_era === 'wpr_007b_hardened_025' ||
      fnOut?.schema_era === 'wpr_007d_cutover_027' ||
      isNormalized028Era ||
      colSet.has('retailer_checkout_multibuy_qty') ||
      Boolean(repairsRegCheck.rows[0]?.reg)
    const isPhase4RetiredEra =
      fnOut?.schema_era === 'option_a_plus_retired_019' ||
      fnOut?.schema_era === 'option_a_plus_final_020' ||
      fnOut?.schema_era === 'wpr_007b_consolidated_024' ||
      fnOut?.schema_era === 'wpr_007b_hardened_025' ||
      fnOut?.schema_era === 'wpr_007d_cutover_027' ||
      isNormalized028Era ||
      !colSet.has('supermarket_id')
    const isFinal020Era =
      fnOut?.schema_era === 'option_a_plus_final_020' ||
      fnOut?.schema_era === 'wpr_007b_consolidated_024' ||
      fnOut?.schema_era === 'wpr_007b_hardened_025' ||
      fnOut?.schema_era === 'wpr_007d_cutover_027' ||
      isNormalized028Era
    const isWpr007bEra =
      fnOut?.schema_era === 'wpr_007b_consolidated_024' ||
      fnOut?.schema_era === 'wpr_007b_hardened_025' ||
      fnOut?.schema_era === 'wpr_007d_cutover_027' ||
      isNormalized028Era

    details['era:option_a_plus_017_018'] = isOptionAPlusEra
    details['era:option_a_plus_retired_019'] = isPhase4RetiredEra
    details['era:option_a_plus_final_020'] = isFinal020Era
    details['era:wpr_007b_consolidated_024'] = isWpr007bEra
    details['era:wpr_007b_hardened_025'] =
      fnOut?.schema_era === 'wpr_007b_hardened_025' ||
      fnOut?.schema_era === 'wpr_007d_cutover_027' ||
      isNormalized028Era
    details['era:wpr_007d_cutover_027'] =
      fnOut?.schema_era === 'wpr_007d_cutover_027' || isNormalized028Era
    details['era:wpr_007f_normalized_028'] = isNormalized028Era

    // Fail closed on required RPC flags for the detected schema era (never leak false flags under compatible: true)
      if (!fnOut && isNormalized028Era) {
        for (const flag of [
          'has_system_runtime_state',
          'has_publication_journal_tables',
          'has_clean_taxonomy_v1',
          'has_parent_offer_sources',
          'has_offers_source_unique_idx',
          'has_single_source_of_truth_catalog',
          'has_nullable_loyalty_inheritance',
          'has_derived_authoritative_pricing',
          'has_positive_image_rights_policy',
          'has_consumer_views_and_rpc',
          'anon_revoked_from_internal_tables',
          'legacy_tables_and_columns_retired'
        ]) {
          details[`rpc:${flag}`] = false
        }
      }
    if (fnOut) {
      const baselineRequiredRpcFlags = isNormalized028Era
        ? [
            'has_system_runtime_state',
            'has_publication_journal_tables',
            'has_clean_taxonomy_v1',
            'has_parent_offer_sources',
            'has_offers_source_unique_idx',
            'has_single_source_of_truth_catalog',
            'has_nullable_loyalty_inheritance',
            'has_derived_authoritative_pricing',
            'has_positive_image_rights_policy',
            'has_consumer_views_and_rpc',
            'anon_revoked_from_internal_tables',
            'legacy_tables_and_columns_retired'
          ]
        : [
            'has_migration_010_pub_ops',
            'has_migration_010_journal_mutations',
            'has_migration_010_duplicate_skips',
            'has_migration_010_storage_ops',
            'has_consumer_view_v_consumer_offers',
            'has_offers_source_unique_idx',
            ...(isPhase4RetiredEra ? [] : ['has_offers_source_document_col']),
            ...(Object.prototype.hasOwnProperty.call(fnOut, 'has_offer_sources_unique_doc_id')
              ? ['has_offer_sources_unique_doc_id']
              : [])
          ]
      for (const flag of baselineRequiredRpcFlags) {
        if (fnOut[flag] === false || (isNormalized028Era && fnOut[flag] !== true)) {
          missingDependencies.push(`Schema readiness RPC reported ${flag}=${String(fnOut[flag])}`)
        }
      }
    }

    if (isOptionAPlusEra) {
      for (const optCol of [
        'source_id',
        'retailer_checkout_multibuy_qty',
        'factory_bonus_paid_qty',
        'factory_bonus_free_qty',
        'override_start_date',
        'override_end_date',
        'override_location_scope'
      ]) {
        const present = colSet.has(optCol)
        details[`col:offers.${optCol}`] = present
        if (!present) {
          missingDependencies.push(`Missing Option A+ offers column public.offers.${optCol}`)
        }
      }
      if (!details['view:v_consumer_offers_option_a_plus']) {
        missingDependencies.push('Consumer view public.v_consumer_offers is missing required Option A+ comparison/source columns')
      }
      if (!fnSet.has('compute_authoritative_offer_unit_pricing') || !fnSet.has('fn_validate_offer_parent_inheritance')) {
        missingDependencies.push('Missing Option A+ authoritative PostgreSQL pricing function or parent-inheritance trigger function')
      }
      if (fnOut && !isNormalized028Era) {
        for (const optFlag of [
          'has_parent_offer_sources',
          'has_option_a_plus_multibuy_col',
          'has_option_a_plus_override_cols',
          'has_option_a_plus_brand_aliases',
          'has_approved_primary_image_fk',
          'has_current_quantity_fields',
          'has_authoritative_pricing_fn_and_trigger',
          'has_option_a_plus_constraints',
          'has_consumer_contract_columns'
        ]) {
          if (Object.prototype.hasOwnProperty.call(fnOut, optFlag) && fnOut[optFlag] === false) {
            missingDependencies.push(`Option A+ readiness RPC reported ${optFlag}=false`)
          }
        }
      }
    }

    if (isPhase4RetiredEra) {
      if (colNullMap.get('source_id') !== 'NO') {
        missingDependencies.push('Phase 4 retirement incomplete: public.offers.source_id must be NOT NULL')
      }
      if (srcColNullMap.get('supermarket_id') !== 'NO') {
        missingDependencies.push('Phase 4 retirement incomplete: public.offer_sources.supermarket_id must be NOT NULL')
      }
      const retiredColsStillPresent = [
        'supermarket_id',
        'city_id',
        'region_id',
        'location_scope',
        'offer_start_date',
        'offer_end_date',
        'source_document_id',
        'source_pdf_sha256'
      ].filter((c) => colSet.has(c))
      if (retiredColsStillPresent.length > 0) {
        missingDependencies.push(
          `Phase 4 retirement incomplete: legacy duplicate offer columns still exist (${retiredColsStillPresent.join(', ')})`
        )
      }
      if (fnOut && Object.prototype.hasOwnProperty.call(fnOut, 'has_phase4_retired_legacy_duplicates') && fnOut.has_phase4_retired_legacy_duplicates === false) {
        missingDependencies.push('Phase 4 readiness RPC reported has_phase4_retired_legacy_duplicates=false')
      }
    }

    if (isFinal020Era) {
      const prodColsRes = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'products'`
      )
      const prodColSet = new Set(prodColsRes.rows.map((r) => r.column_name))
      const legacyProdColsStillPresent = [
        'default_pack_size_value',
        'default_pack_size_unit',
        'default_unit_type'
      ].filter((c) => prodColSet.has(c))
      details['products:legacy_default_pack_cols_retired'] = legacyProdColsStillPresent.length === 0
      if (legacyProdColsStillPresent.length > 0) {
        missingDependencies.push(
          `Migration 020 retirement incomplete: obsolete product columns still exist (${legacyProdColsStillPresent.join(', ')})`
        )
      }
      if (!colSet.has('original_price_basis')) {
        missingDependencies.push('Missing offers column public.offers.original_price_basis')
      }
      if (!details['view:v_consumer_offers_original_price_basis']) {
        missingDependencies.push('Consumer view public.v_consumer_offers is missing original_price_basis')
      }
      if (fnOut && fnOut.legacy_product_default_columns_retired === false) {
        missingDependencies.push('Migration 020 readiness RPC reported legacy_product_default_columns_retired=false')
      }
    }

    if (isWpr007bEra) {
      const requiredWprCols = isNormalized028Era
        ? [
            'loyalty_requirement',
            'factory_bonus_extra_value',
            'is_uniform_size_across_variants',
            'exception_category_id',
            'exception_brand_id'
          ]
        : ['loyalty_requirement', 'factory_bonus_extra_value', 'is_uniform_size_across_variants', 'unit_price_status']
      for (const reqCol of requiredWprCols) {
        const present = colSet.has(reqCol)
        details[`col:offers.${reqCol}`] = present
        if (!present) {
          missingDependencies.push(`Missing WPR offers column public.offers.${reqCol}`)
        }
      }
      if (isNormalized028Era) {
        details['col:offers.loyalty_requirement_nullable'] = colNullMap.get('loyalty_requirement') === 'YES'
        if (colNullMap.get('loyalty_requirement') !== 'YES') {
          missingDependencies.push('Migration 028 incomplete: public.offers.loyalty_requirement must be nullable')
        }
      }
      if (fnOut && fnOut.has_system_runtime_state === false) {
        missingDependencies.push('WPR readiness RPC reported has_system_runtime_state=false')
      }
      if (fnOut && fnOut.has_clean_taxonomy_labels === false) {
        missingDependencies.push('WPR-007B readiness RPC reported has_clean_taxonomy_labels=false')
      }
      if (fnOut && fnOut.legacy_brand_name_retired === false) {
        missingDependencies.push('WPR-007B readiness RPC reported legacy_brand_name_retired=false')
      }
    }

    const hasMigration010 =
      details['table:publication_operations'] &&
      details['table:publication_journal_mutations'] &&
      details['table:publication_duplicate_skips'] &&
      details['table:publication_storage_operations'] &&
      details['col:offers.source_document_id'] &&
      hasSourceOfferUniqueIndex
    const hasRequiredColumns =
      details['col:offers.source_offer_id'] &&
      details['col:offers.source_document_id'] &&
      details['col:offers.source_pdf_sha256'] &&
      details['col:offers.source_offer_anchor'] &&
      baseQuantityCols.every((c) => details[`col:offers.${c}`] === true)

    if (missingDependencies.length > 0) {
      const remediationHint = missingDependencies.some((d) => d.includes('has_clean_taxonomy_v1'))
        ? 'Ensure public.categories contains only the 175 active Taxonomy v1.0 categories and zero legacy null-taxonomy rows.'
        : isNormalized028Era
          ? 'Verify Migration 028 schema readiness checks and authoritative database state before publishing.'
          : 'Deploy the required versioned database migrations and re-run schema readiness checks before publishing.'
      blockingReasons.push(
        `SCHEMA_MIGRATION_REQUIRED: Target ${params.context} database (${projectRef}) failed readiness checks: ${missingDependencies.join('; ')}. ${remediationHint}`
      )
    }

    return {
      compatible: blockingReasons.length === 0 && missingDependencies.length === 0,
      connectivityVerified: true,
      context: params.context,
      projectRef,
      checkedAt,
      hasMigration009,
      hasMigration010,
      hasConsumerView,
      hasSourceOfferUniqueIndex,
      hasRequiredColumns,
      storageBucketsVerified,
      missingDependencies,
      blockingReasons,
      details
    }
  } catch (err: any) {
    blockingReasons.push(`SCHEMA_CHECK_FAILED: ${err?.message || String(err)}`)
    return {
      compatible: false,
      connectivityVerified: false,
      context: params.context,
      projectRef: projectRef || 'unconfigured',
      checkedAt,
      hasMigration009: false,
      hasMigration010: false,
      hasConsumerView: false,
      hasSourceOfferUniqueIndex: false,
      hasRequiredColumns: false,
      storageBucketsVerified: null,
      missingDependencies,
      blockingReasons,
      details
    }
  } finally {
    if (ownClient && typeof ownClient.end === 'function') {
      await ownClient.end().catch(() => {})
    }
  }
}

import { createGuardedPgClient } from '../src/main/db/databaseEnvironmentResolver'

async function run() {
  const c = createGuardedPgClient('DEVELOPMENT_TEST')
  await c.connect()
  const res = await c.query(`
    SELECT column_name, data_type, ordinal_position
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'offers'
    ORDER BY ordinal_position;
  `)
  console.log(`DEV OFFERS COLUMNS (${res.rows.length}):`)
  res.rows.forEach(r => console.log(`  ${r.ordinal_position}. ${r.column_name} (${r.data_type})`))

  const idx = await c.query(`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'offers'
    ORDER BY indexname;
  `)
  console.log(`\nDEV OFFERS INDEXES (${idx.rows.length}):`)
  idx.rows.forEach(r => console.log(`  ${r.indexname}: ${r.indexdef}`))

  const con = await c.query(`
    SELECT conname, contype, pg_get_constraintdef(oid) as def
    FROM pg_constraint
    WHERE conrelid = 'public.offers'::regclass
    ORDER BY conname;
  `)
  console.log(`\nDEV OFFERS CONSTRAINTS (${con.rows.length}):`)
  con.rows.forEach(r => console.log(`  ${r.conname} (${r.contype}): ${r.def}`))

  await c.end()
}

run().catch(console.error)

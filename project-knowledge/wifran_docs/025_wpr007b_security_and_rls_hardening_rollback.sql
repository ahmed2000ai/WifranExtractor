-- ============================================================================
-- Rollback for Migration 025 (WPR-007B Security & RLS Hardening)
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

GRANT SELECT ON public.brands, public.categories, public.cities, public.offer_sources,
  public.product_aliases, public.products, public.regions, public.supermarket_regions,
  public.supermarkets, public.units, public.product_images, public.offer_display_images
TO anon, authenticated;

CREATE POLICY "Allow public read access to categories" ON public.categories FOR SELECT USING (true);
CREATE POLICY "Allow public read access to supermarkets" ON public.supermarkets FOR SELECT USING (true);
CREATE POLICY "Allow public read access to cities" ON public.cities FOR SELECT USING (true);
CREATE POLICY "Allow public read access to regions" ON public.regions FOR SELECT USING (true);
CREATE POLICY "Allow public read access to brands" ON public.brands FOR SELECT USING (true);
CREATE POLICY "Allow public read access to products" ON public.products FOR SELECT USING (true);
CREATE POLICY "Allow public read access to offer_sources" ON public.offer_sources FOR SELECT USING (true);
CREATE POLICY "Allow public read access to units" ON public.units FOR SELECT USING (true);

DO $$
BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    DELETE FROM public._applied_migrations
    WHERE id = '025_wpr007b_security_and_rls_hardening.sql';
  END IF;
END $$;

COMMIT;

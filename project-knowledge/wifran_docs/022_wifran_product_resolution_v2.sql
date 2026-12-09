-- ============================================================================
-- Migration 022: WPR-006A Product Resolver v2.0 Integration (Additive & Safe)
-- ============================================================================
-- Purpose:
--   1. Add taxonomy_id & taxonomy_version to public.categories and seed the
--      175 Approved Product Taxonomy v1.0 categories without altering existing
--      13 legacy category UUIDs or consumer contracts.
--   2. Add additive identity & resolution provenance columns to public.products:
--      identity_type, identity_quality, model_number, package_form,
--      packaging_type, resolution_source, resolution_batch_id.
--   3. Add additive association quality & resolution provenance columns to
--      public.offers: association_quality, resolution_scope,
--      resolution_coverage, exact_identity_candidate, resolution_batch_id,
--      resolution_operation_id, source_identity_correction, approved_taxonomy_id.
--   4. Add internal wpr_resolution_batches & wpr_resolution_imports audit/idempotency
--      tables with RLS enabled (service_role only).
--
-- Safety:
--   - 100% additive; zero changes to existing rows, v_consumer_offers, or
--     triggers. Existing products/offers keep all existing verification_status
--     and catalog_match_status semantics.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Categories: Approved Taxonomy v1.0 columns + unique index
ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS taxonomy_id text,
  ADD COLUMN IF NOT EXISTS taxonomy_version text DEFAULT '1.0'::text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_categories_taxonomy_id
  ON public.categories (taxonomy_id)
  WHERE taxonomy_id IS NOT NULL;

-- Seed all 175 Approved Product Taxonomy v1.0 categories idempotently
-- (Parents first / ordered as in Wifran_Product_Taxonomy_v1.0.json)
INSERT INTO public.categories (
  id, parent_id, name_ar, name_en, slug, is_active, sort_order, requires_unit_price, taxonomy_id, taxonomy_version
)
VALUES
  ('c988d050-3361-4e39-86d7-449120f3b1c9'::uuid, NULL::uuid, 'الفواكه والخضروات', 'Fruits & Vegetables', 'cat-0001-fruits-vegetables', true, 100, true, 'CAT-0001', '1.0'),
  ('11b8062b-a0af-4005-8d94-e67a4bca30dc'::uuid, 'c988d050-3361-4e39-86d7-449120f3b1c9'::uuid, 'الفواكه والخضروات:الفواكه الطازجة', 'Fruits & Vegetables:Fresh Fruits', 'cat-0001-001-fruits-vegetables-fresh-fruits', true, 101, true, 'CAT-0001-001', '1.0'),
  ('95637989-d68a-4eaa-809a-5f21b1186a2b'::uuid, 'c988d050-3361-4e39-86d7-449120f3b1c9'::uuid, 'الفواكه والخضروات:الخضروات الطازجة', 'Fruits & Vegetables:Fresh Vegetables', 'cat-0001-002-fruits-vegetables-fresh-vegetables', true, 102, true, 'CAT-0001-002', '1.0'),
  ('03139b4c-29a6-4be3-8d92-aa0c7c4fa2a5'::uuid, 'c988d050-3361-4e39-86d7-449120f3b1c9'::uuid, 'الفواكه والخضروات:الأعشاب الطازجة', 'Fruits & Vegetables:Fresh Herbs', 'cat-0001-003-fruits-vegetables-fresh-herbs', true, 103, true, 'CAT-0001-003', '1.0'),
  ('c9632a33-b760-41e4-8f4a-4af462989a5f'::uuid, 'c988d050-3361-4e39-86d7-449120f3b1c9'::uuid, 'الفواكه والخضروات:التمور', 'Fruits & Vegetables:Dates', 'cat-0001-004-fruits-vegetables-dates', true, 104, true, 'CAT-0001-004', '1.0'),
  ('a6d93fb5-1af5-4338-8daa-9fe1788cc776'::uuid, 'c988d050-3361-4e39-86d7-449120f3b1c9'::uuid, 'الفواكه والخضروات:الفطر الطازج', 'Fruits & Vegetables:Fresh Mushrooms', 'cat-0001-005-fruits-vegetables-fresh-mushrooms', true, 105, true, 'CAT-0001-005', '1.0'),
  ('e7a5426d-15e3-419b-8e04-7f7c969f4373'::uuid, 'c988d050-3361-4e39-86d7-449120f3b1c9'::uuid, 'الفواكه والخضروات:الفواكه والخضروات المقطعة الطازجة', 'Fruits & Vegetables:Fresh-Cut Produce', 'cat-0001-006-fruits-vegetables-fresh-cut-produce', true, 106, true, 'CAT-0001-006', '1.0'),
  ('f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, NULL::uuid, 'اللحوم والدواجن والأسماك', 'Meat, Poultry & Seafood', 'cat-0002-meat-poultry-seafood', true, 107, true, 'CAT-0002', '1.0'),
  ('654e67a4-944a-4527-8db3-2b186f124c39'::uuid, 'f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, 'اللحوم والدواجن والأسماك:لحوم الأبقار والعجول', 'Meat, Poultry & Seafood:Beef & Veal', 'cat-0002-001-meat-poultry-seafood-beef-veal', true, 108, true, 'CAT-0002-001', '1.0'),
  ('75036e49-76b3-43a0-82ab-eeb2d67b9ff1'::uuid, 'f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, 'اللحوم والدواجن والأسماك:لحوم الأغنام والماعز', 'Meat, Poultry & Seafood:Lamb & Goat', 'cat-0002-002-meat-poultry-seafood-lamb-goat', true, 109, true, 'CAT-0002-002', '1.0'),
  ('3ec7bdd7-9c33-4792-8391-def1e871fc39'::uuid, 'f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, 'اللحوم والدواجن والأسماك:لحوم الإبل', 'Meat, Poultry & Seafood:Camel Meat', 'cat-0002-003-meat-poultry-seafood-camel-meat', true, 110, true, 'CAT-0002-003', '1.0'),
  ('2291088f-e6cd-41c2-8ff1-86a741c99230'::uuid, 'f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, 'اللحوم والدواجن والأسماك:الدواجن', 'Meat, Poultry & Seafood:Poultry', 'cat-0002-004-meat-poultry-seafood-poultry', true, 111, true, 'CAT-0002-004', '1.0'),
  ('4917060a-dad3-4c4c-8357-6ec88c8623fb'::uuid, 'f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, 'اللحوم والدواجن والأسماك:الأسماك', 'Meat, Poultry & Seafood:Fish', 'cat-0002-005-meat-poultry-seafood-fish', true, 112, true, 'CAT-0002-005', '1.0'),
  ('1dd6400c-c391-4c56-87ba-e31871793437'::uuid, 'f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, 'اللحوم والدواجن والأسماك:القشريات والمأكولات البحرية', 'Meat, Poultry & Seafood:Shellfish & Seafood', 'cat-0002-006-meat-poultry-seafood-shellfish-seafood', true, 113, true, 'CAT-0002-006', '1.0'),
  ('40e2a900-baf3-41c0-8ae0-3b75c8844951'::uuid, 'f0c7023a-2078-4bda-81c2-bd1dd1e97c1b'::uuid, 'اللحوم والدواجن والأسماك:اللحوم المصنعة', 'Meat, Poultry & Seafood:Processed Meat', 'cat-0002-007-meat-poultry-seafood-processed-meat', true, 114, true, 'CAT-0002-007', '1.0'),
  ('a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, NULL::uuid, 'الألبان والبيض', 'Dairy & Eggs', 'cat-0003-dairy-eggs', true, 115, true, 'CAT-0003', '1.0'),
  ('2aa1e41e-2d76-4e0c-8fd4-a5f367029b2e'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:الحليب', 'Dairy & Eggs:Milk', 'cat-0003-001-dairy-eggs-milk', true, 116, true, 'CAT-0003-001', '1.0'),
  ('d14aaa0c-8c29-4552-849c-710e29add7ed'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:الحليب المجفف', 'Dairy & Eggs:Milk Powder', 'cat-0003-002-dairy-eggs-milk-powder', true, 117, true, 'CAT-0003-002', '1.0'),
  ('4a34cae0-3d38-4942-88ce-5331a809db30'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:الزبادي', 'Dairy & Eggs:Yogurt', 'cat-0003-003-dairy-eggs-yogurt', true, 118, true, 'CAT-0003-003', '1.0'),
  ('c81985f6-9374-4414-8afa-16a7f0ab2bf3'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:اللبن', 'Dairy & Eggs:Laban', 'cat-0003-004-dairy-eggs-laban', true, 119, true, 'CAT-0003-004', '1.0'),
  ('831354aa-2d97-4032-8472-49c77a256530'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:اللبنة', 'Dairy & Eggs:Labneh', 'cat-0003-005-dairy-eggs-labneh', true, 120, true, 'CAT-0003-005', '1.0'),
  ('4d43a6ef-9662-48d3-870e-b27863d28df7'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:الأجبان', 'Dairy & Eggs:Cheese', 'cat-0003-006-dairy-eggs-cheese', true, 121, true, 'CAT-0003-006', '1.0'),
  ('c8064df2-1dc4-49d3-8d4c-051a062a2ad0'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:الزبدة', 'Dairy & Eggs:Butter', 'cat-0003-007-dairy-eggs-butter', true, 122, true, 'CAT-0003-007', '1.0'),
  ('83eda1bd-b5cf-4292-86fc-8b66f3524655'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:القشطة والكريمة', 'Dairy & Eggs:Cream', 'cat-0003-008-dairy-eggs-cream', true, 123, true, 'CAT-0003-008', '1.0'),
  ('0a7c0fba-e8a0-4389-8820-79c3eb445bd9'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:حلويات الألبان', 'Dairy & Eggs:Dairy Desserts', 'cat-0003-009-dairy-eggs-dairy-desserts', true, 124, true, 'CAT-0003-009', '1.0'),
  ('57aa2797-9dbf-49f0-84ef-4bb4f7d59987'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:البيض', 'Dairy & Eggs:Eggs', 'cat-0003-010-dairy-eggs-eggs', true, 125, true, 'CAT-0003-010', '1.0'),
  ('5cd0f66d-9a63-4b68-804c-6be724c57e78'::uuid, 'a283df8c-3f1c-4f7d-83ba-0ccb97a24f5d'::uuid, 'الألبان والبيض:بدائل الألبان', 'Dairy & Eggs:Dairy Alternatives', 'cat-0003-011-dairy-eggs-dairy-alternatives', true, 126, true, 'CAT-0003-011', '1.0'),
  ('7da4972d-e5af-4f68-82ae-1bf833eecb1e'::uuid, NULL::uuid, 'المخبوزات والمعجنات', 'Bakery & Pastries', 'cat-0004-bakery-pastries', true, 127, true, 'CAT-0004', '1.0'),
  ('bf63eef2-d8e9-4e08-8fff-eda6d4175526'::uuid, '7da4972d-e5af-4f68-82ae-1bf833eecb1e'::uuid, 'المخبوزات والمعجنات:الخبز', 'Bakery & Pastries:Bread', 'cat-0004-001-bakery-pastries-bread', true, 128, true, 'CAT-0004-001', '1.0'),
  ('3c4cdcf0-7a40-4a29-8bfd-fe0937332477'::uuid, '7da4972d-e5af-4f68-82ae-1bf833eecb1e'::uuid, 'المخبوزات والمعجنات:الخبز المسطح', 'Bakery & Pastries:Flatbread', 'cat-0004-002-bakery-pastries-flatbread', true, 129, true, 'CAT-0004-002', '1.0'),
  ('48b06744-b109-4733-8b2e-1aca08863e91'::uuid, '7da4972d-e5af-4f68-82ae-1bf833eecb1e'::uuid, 'المخبوزات والمعجنات:خبز التوست والخبز الصغير', 'Bakery & Pastries:Toast & Buns', 'cat-0004-003-bakery-pastries-toast-buns', true, 130, true, 'CAT-0004-003', '1.0'),
  ('0dc08d1f-d807-4d1f-8b01-606e979224d4'::uuid, '7da4972d-e5af-4f68-82ae-1bf833eecb1e'::uuid, 'المخبوزات والمعجنات:الكرواسون والمعجنات', 'Bakery & Pastries:Croissants & Pastries', 'cat-0004-004-bakery-pastries-croissants-pastries', true, 131, true, 'CAT-0004-004', '1.0'),
  ('af9f8e30-0175-485b-80c2-4c1dfc2efa4f'::uuid, '7da4972d-e5af-4f68-82ae-1bf833eecb1e'::uuid, 'المخبوزات والمعجنات:الكيك والحلويات', 'Bakery & Pastries:Cakes & Desserts', 'cat-0004-005-bakery-pastries-cakes-desserts', true, 132, true, 'CAT-0004-005', '1.0'),
  ('84631f39-6503-4377-8241-d71ba22375be'::uuid, '7da4972d-e5af-4f68-82ae-1bf833eecb1e'::uuid, 'المخبوزات والمعجنات:الحلويات العربية', 'Bakery & Pastries:Arabic Sweets', 'cat-0004-006-bakery-pastries-arabic-sweets', true, 133, true, 'CAT-0004-006', '1.0'),
  ('278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, NULL::uuid, 'الأرز والمعكرونة والحبوب', 'Rice, Pasta & Grains', 'cat-0005-rice-pasta-grains', true, 134, true, 'CAT-0005', '1.0'),
  ('ebbe036e-e42f-4926-8ae0-1f70bdedc883'::uuid, '278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, 'الأرز والمعكرونة والحبوب:الأرز', 'Rice, Pasta & Grains:Rice', 'cat-0005-001-rice-pasta-grains-rice', true, 135, true, 'CAT-0005-001', '1.0'),
  ('48e04c42-3450-4087-84e9-64f085c0ab9b'::uuid, '278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, 'الأرز والمعكرونة والحبوب:المعكرونة', 'Rice, Pasta & Grains:Pasta', 'cat-0005-002-rice-pasta-grains-pasta', true, 136, true, 'CAT-0005-002', '1.0'),
  ('7a6e23ec-6bc8-4faa-8198-16d308ae8f47'::uuid, '278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, 'الأرز والمعكرونة والحبوب:النودلز', 'Rice, Pasta & Grains:Noodles', 'cat-0005-003-rice-pasta-grains-noodles', true, 137, true, 'CAT-0005-003', '1.0'),
  ('2158f9c4-ba2f-473e-87b6-6ef0ed09e7a2'::uuid, '278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, 'الأرز والمعكرونة والحبوب:الدقيق', 'Rice, Pasta & Grains:Flour', 'cat-0005-004-rice-pasta-grains-flour', true, 138, true, 'CAT-0005-004', '1.0'),
  ('657c86f2-134e-4a27-8fee-0d6f901c2a28'::uuid, '278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, 'الأرز والمعكرونة والحبوب:الحبوب', 'Rice, Pasta & Grains:Grains', 'cat-0005-005-rice-pasta-grains-grains', true, 139, true, 'CAT-0005-005', '1.0'),
  ('947fa2c3-a6f9-455b-8119-24412511de31'::uuid, '278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, 'الأرز والمعكرونة والحبوب:البقوليات الجافة', 'Rice, Pasta & Grains:Dried Pulses', 'cat-0005-006-rice-pasta-grains-dried-pulses', true, 140, true, 'CAT-0005-006', '1.0'),
  ('c7f8e3d9-7963-41eb-86b2-4e03d4435be7'::uuid, '278b0270-b5be-41e8-8fc8-273d21b5eb34'::uuid, 'الأرز والمعكرونة والحبوب:السميد والنشا', 'Rice, Pasta & Grains:Semolina & Starch', 'cat-0005-007-rice-pasta-grains-semolina-starch', true, 141, true, 'CAT-0005-007', '1.0'),
  ('7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, NULL::uuid, 'مستلزمات الطبخ والخبز', 'Cooking & Baking Essentials', 'cat-0006-cooking-baking-essentials', true, 142, true, 'CAT-0006', '1.0'),
  ('c4dff942-d1cb-44b4-822b-eae9f76f8bf9'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:زيوت الطبخ', 'Cooking & Baking Essentials:Cooking Oils', 'cat-0006-001-cooking-baking-essentials-cooking-oils', true, 143, true, 'CAT-0006-001', '1.0'),
  ('7b8a9100-1291-40e3-80a3-c23ffdb294c9'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:السمن', 'Cooking & Baking Essentials:Ghee', 'cat-0006-002-cooking-baking-essentials-ghee', true, 144, true, 'CAT-0006-002', '1.0'),
  ('66c70843-b8f3-4295-87c9-ff215cc57ebb'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:السكر والمحليات', 'Cooking & Baking Essentials:Sugar & Sweeteners', 'cat-0006-003-cooking-baking-essentials-sugar-sweeteners', true, 145, true, 'CAT-0006-003', '1.0'),
  ('2e4a72fa-7e03-44d4-805d-4d4bfadcfd70'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:الملح', 'Cooking & Baking Essentials:Salt', 'cat-0006-004-cooking-baking-essentials-salt', true, 146, true, 'CAT-0006-004', '1.0'),
  ('7d7ec8f6-8da9-473f-8b24-7b850cf921d2'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:البهارات والتوابل', 'Cooking & Baking Essentials:Spices & Seasonings', 'cat-0006-005-cooking-baking-essentials-spices-seasonings', true, 147, true, 'CAT-0006-005', '1.0'),
  ('53c8e2ac-abe8-43d4-8080-580a779a7c60'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:مكونات الخَبز', 'Cooking & Baking Essentials:Baking Ingredients', 'cat-0006-006-cooking-baking-essentials-baking-ingredients', true, 148, true, 'CAT-0006-006', '1.0'),
  ('15bc39b8-0013-458a-829f-680314198739'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:الصلصات والمنكهات', 'Cooking & Baking Essentials:Sauces & Condiments', 'cat-0006-007-cooking-baking-essentials-sauces-condiments', true, 149, true, 'CAT-0006-007', '1.0'),
  ('75dd578e-d4a7-41ca-829b-486009ac1c1f'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:الخل وتتبيلات السلطات', 'Cooking & Baking Essentials:Vinegar & Dressings', 'cat-0006-008-cooking-baking-essentials-vinegar-dressings', true, 150, true, 'CAT-0006-008', '1.0'),
  ('de182265-1a9f-4aa6-8657-605443d05555'::uuid, '7129a0ed-3181-42e2-8337-33ce7fbcaff9'::uuid, 'مستلزمات الطبخ والخبز:معجون الطماطم', 'Cooking & Baking Essentials:Tomato Paste', 'cat-0006-009-cooking-baking-essentials-tomato-paste', true, 151, true, 'CAT-0006-009', '1.0'),
  ('b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, NULL::uuid, 'الأغذية المعلبة والمحفوظة', 'Canned & Preserved Food', 'cat-0007-canned-preserved-food', true, 152, true, 'CAT-0007', '1.0'),
  ('4b323400-c820-461b-81d2-a1d9137b2437'::uuid, 'b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, 'الأغذية المعلبة والمحفوظة:المأكولات البحرية المعلبة', 'Canned & Preserved Food:Canned Seafood', 'cat-0007-001-canned-preserved-food-canned-seafood', true, 153, true, 'CAT-0007-001', '1.0'),
  ('a925cb08-97f0-411f-8097-d9ef64a7429d'::uuid, 'b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, 'الأغذية المعلبة والمحفوظة:اللحوم المعلبة', 'Canned & Preserved Food:Canned Meat', 'cat-0007-002-canned-preserved-food-canned-meat', true, 154, true, 'CAT-0007-002', '1.0'),
  ('cfeecc00-4c43-4a4a-82c7-a490c3143cb6'::uuid, 'b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, 'الأغذية المعلبة والمحفوظة:الخضروات المعلبة', 'Canned & Preserved Food:Canned Vegetables', 'cat-0007-003-canned-preserved-food-canned-vegetables', true, 155, true, 'CAT-0007-003', '1.0'),
  ('a7fce965-bd85-4746-811b-d4af60c4bc8c'::uuid, 'b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, 'الأغذية المعلبة والمحفوظة:الفواكه المعلبة', 'Canned & Preserved Food:Canned Fruits', 'cat-0007-004-canned-preserved-food-canned-fruits', true, 156, true, 'CAT-0007-004', '1.0'),
  ('910dec33-3dc2-400d-86f6-697ceeaf45c8'::uuid, 'b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, 'الأغذية المعلبة والمحفوظة:البقوليات المعلبة', 'Canned & Preserved Food:Canned Pulses', 'cat-0007-005-canned-preserved-food-canned-pulses', true, 157, true, 'CAT-0007-005', '1.0'),
  ('62a7ccf7-48a4-49dc-8096-b1c46b205446'::uuid, 'b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, 'الأغذية المعلبة والمحفوظة:الزيتون والمخللات', 'Canned & Preserved Food:Olives & Pickles', 'cat-0007-006-canned-preserved-food-olives-pickles', true, 158, true, 'CAT-0007-006', '1.0'),
  ('c6705f90-5948-43cf-8039-df1132e92276'::uuid, 'b2f59b5a-1641-4ebf-8c91-90ec4049de80'::uuid, 'الأغذية المعلبة والمحفوظة:الأغذية المحفوظة', 'Canned & Preserved Food:Preserved Food', 'cat-0007-007-canned-preserved-food-preserved-food', true, 159, true, 'CAT-0007-007', '1.0'),
  ('ec3d1f07-7509-4765-8490-27909e46a772'::uuid, NULL::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن', 'Breakfast & Spreads', 'cat-0008-breakfast-spreads', true, 160, true, 'CAT-0008', '1.0'),
  ('689cda9a-c303-4148-850b-46e8ea39da5e'::uuid, 'ec3d1f07-7509-4765-8490-27909e46a772'::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن:حبوب الإفطار', 'Breakfast & Spreads:Breakfast Cereals', 'cat-0008-001-breakfast-spreads-breakfast-cereals', true, 161, true, 'CAT-0008-001', '1.0'),
  ('24ccb638-ebf4-4fc7-86a8-c61d00c64990'::uuid, 'ec3d1f07-7509-4765-8490-27909e46a772'::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن:الشوفان والجرانولا', 'Breakfast & Spreads:Oats & Granola', 'cat-0008-002-breakfast-spreads-oats-granola', true, 162, true, 'CAT-0008-002', '1.0'),
  ('fdbd0184-1d2a-4d13-827b-a2b680c63503'::uuid, 'ec3d1f07-7509-4765-8490-27909e46a772'::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن:العسل', 'Breakfast & Spreads:Honey', 'cat-0008-003-breakfast-spreads-honey', true, 163, true, 'CAT-0008-003', '1.0'),
  ('f502ed37-7428-4e73-8a0a-395d9a68a431'::uuid, 'ec3d1f07-7509-4765-8490-27909e46a772'::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن:المربى', 'Breakfast & Spreads:Jam', 'cat-0008-004-breakfast-spreads-jam', true, 164, true, 'CAT-0008-004', '1.0'),
  ('e4272d95-1445-41f8-8108-96be33a03ba3'::uuid, 'ec3d1f07-7509-4765-8490-27909e46a772'::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن:زبدة المكسرات', 'Breakfast & Spreads:Nut Butters', 'cat-0008-005-breakfast-spreads-nut-butters', true, 165, true, 'CAT-0008-005', '1.0'),
  ('7f49513e-7ea1-4202-82c4-44c765b4422a'::uuid, 'ec3d1f07-7509-4765-8490-27909e46a772'::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن:الشوكولاتة القابلة للدهن', 'Breakfast & Spreads:Chocolate Spreads', 'cat-0008-006-breakfast-spreads-chocolate-spreads', true, 166, true, 'CAT-0008-006', '1.0'),
  ('44385750-1b83-4cc2-83db-94d545baca30'::uuid, 'ec3d1f07-7509-4765-8490-27909e46a772'::uuid, 'أطعمة الإفطار والأطعمة القابلة للدهن:الطحينة', 'Breakfast & Spreads:Tahini', 'cat-0008-007-breakfast-spreads-tahini', true, 167, true, 'CAT-0008-007', '1.0'),
  ('71765a04-bcd5-4c5f-81b6-46593cdb3041'::uuid, NULL::uuid, 'الأغذية المجمدة', 'Frozen Food', 'cat-0009-frozen-food', true, 168, true, 'CAT-0009', '1.0'),
  ('8802e219-5625-4eac-87c6-b980f273ce66'::uuid, '71765a04-bcd5-4c5f-81b6-46593cdb3041'::uuid, 'الأغذية المجمدة:الخضروات المجمدة', 'Frozen Food:Frozen Vegetables', 'cat-0009-001-frozen-food-frozen-vegetables', true, 169, true, 'CAT-0009-001', '1.0'),
  ('1629368e-a383-424e-8253-9e8166df668b'::uuid, '71765a04-bcd5-4c5f-81b6-46593cdb3041'::uuid, 'الأغذية المجمدة:الفواكه المجمدة', 'Frozen Food:Frozen Fruits', 'cat-0009-002-frozen-food-frozen-fruits', true, 170, true, 'CAT-0009-002', '1.0'),
  ('c042be5e-709d-472b-8afc-f95db315a086'::uuid, '71765a04-bcd5-4c5f-81b6-46593cdb3041'::uuid, 'الأغذية المجمدة:المعجنات والعجائن المجمدة', 'Frozen Food:Frozen Pastries & Dough', 'cat-0009-003-frozen-food-frozen-pastries-dough', true, 171, true, 'CAT-0009-003', '1.0'),
  ('c0882a9f-37fb-47ae-8218-7e531bb29a74'::uuid, '71765a04-bcd5-4c5f-81b6-46593cdb3041'::uuid, 'الأغذية المجمدة:الوجبات الجاهزة المجمدة', 'Frozen Food:Frozen Prepared Meals', 'cat-0009-004-frozen-food-frozen-prepared-meals', true, 172, true, 'CAT-0009-004', '1.0'),
  ('4811af04-d0a4-47cf-8ed2-7e37472a4d4b'::uuid, '71765a04-bcd5-4c5f-81b6-46593cdb3041'::uuid, 'الأغذية المجمدة:منتجات البطاطس المجمدة', 'Frozen Food:Frozen Potato Products', 'cat-0009-005-frozen-food-frozen-potato-products', true, 173, true, 'CAT-0009-005', '1.0'),
  ('3faa414e-e851-4b2d-89d6-06bf24ff7743'::uuid, '71765a04-bcd5-4c5f-81b6-46593cdb3041'::uuid, 'الأغذية المجمدة:الآيس كريم والحلويات المجمدة', 'Frozen Food:Ice Cream & Frozen Desserts', 'cat-0009-006-frozen-food-ice-cream-frozen-desserts', true, 174, true, 'CAT-0009-006', '1.0'),
  ('4909ffc8-d001-405e-8556-0b60da372327'::uuid, NULL::uuid, 'الوجبات الخفيفة والحلويات', 'Snacks & Confectionery', 'cat-0010-snacks-confectionery', true, 175, true, 'CAT-0010', '1.0'),
  ('f792a987-87ef-443c-83c6-a16e1f9cba71'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:رقائق البطاطس والوجبات الخفيفة المالحة', 'Snacks & Confectionery:Chips & Savory Snacks', 'cat-0010-001-snacks-confectionery-chips-savory-snacks', true, 176, true, 'CAT-0010-001', '1.0'),
  ('926c40ad-de1c-4f71-85d8-dccfd718f415'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:البسكويت والكوكيز', 'Snacks & Confectionery:Biscuits & Cookies', 'cat-0010-002-snacks-confectionery-biscuits-cookies', true, 177, true, 'CAT-0010-002', '1.0'),
  ('f70da403-a51c-4964-8ea6-075d56ac175e'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:المقرمشات', 'Snacks & Confectionery:Crackers', 'cat-0010-003-snacks-confectionery-crackers', true, 178, true, 'CAT-0010-003', '1.0'),
  ('c70b4fd7-0490-472a-8d5c-1554b33ab7e2'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:الشوكولاتة', 'Snacks & Confectionery:Chocolate', 'cat-0010-004-snacks-confectionery-chocolate', true, 179, true, 'CAT-0010-004', '1.0'),
  ('c0668cbb-9217-4871-83f1-30d3f930da6c'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:الحلوى والعلكة', 'Snacks & Confectionery:Candy & Gum', 'cat-0010-005-snacks-confectionery-candy-gum', true, 180, true, 'CAT-0010-005', '1.0'),
  ('dcf0107e-172a-4864-85b7-b29700cc2833'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:المكسرات والبذور', 'Snacks & Confectionery:Nuts & Seeds', 'cat-0010-006-snacks-confectionery-nuts-seeds', true, 181, true, 'CAT-0010-006', '1.0'),
  ('e3999078-1872-4554-80f1-094cbef175ae'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:الفواكه المجففة', 'Snacks & Confectionery:Dried Fruits', 'cat-0010-007-snacks-confectionery-dried-fruits', true, 182, true, 'CAT-0010-007', '1.0'),
  ('9c09cf3e-fdc3-47ba-8168-734f0601bef3'::uuid, '4909ffc8-d001-405e-8556-0b60da372327'::uuid, 'الوجبات الخفيفة والحلويات:ألواح الوجبات الخفيفة', 'Snacks & Confectionery:Snack Bars', 'cat-0010-008-snacks-confectionery-snack-bars', true, 183, true, 'CAT-0010-008', '1.0'),
  ('15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, NULL::uuid, 'المشروبات', 'Beverages', 'cat-0011-beverages', true, 184, true, 'CAT-0011', '1.0'),
  ('4f9fbe22-c8fc-4293-81af-99e5b9214f5a'::uuid, '15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, 'المشروبات:مياه الشرب', 'Beverages:Drinking Water', 'cat-0011-001-beverages-drinking-water', true, 185, true, 'CAT-0011-001', '1.0'),
  ('e8017ff5-5e6d-47d1-8594-9065cdb8960a'::uuid, '15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, 'المشروبات:العصائر', 'Beverages:Juices', 'cat-0011-002-beverages-juices', true, 186, true, 'CAT-0011-002', '1.0'),
  ('cfd8a643-5b87-4568-8d65-2a219aa3b17f'::uuid, '15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, 'المشروبات:المشروبات الغازية', 'Beverages:Soft Drinks', 'cat-0011-003-beverages-soft-drinks', true, 187, true, 'CAT-0011-003', '1.0'),
  ('df0cf8ab-39d6-4793-8bc3-94a2f0d5f430'::uuid, '15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, 'المشروبات:مشروبات الطاقة', 'Beverages:Energy Drinks', 'cat-0011-004-beverages-energy-drinks', true, 188, true, 'CAT-0011-004', '1.0'),
  ('f5514c22-f02e-4fb7-83fc-5e3027767250'::uuid, '15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, 'المشروبات:المشروبات الرياضية', 'Beverages:Sports Drinks', 'cat-0011-005-beverages-sports-drinks', true, 189, true, 'CAT-0011-005', '1.0'),
  ('3dca38c9-33b0-4dcb-86a6-c71625617ac9'::uuid, '15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, 'المشروبات:مشروبات الشعير غير الكحولية', 'Beverages:Non-Alcoholic Malt Drinks', 'cat-0011-006-beverages-non-alcoholic-malt-drinks', true, 190, true, 'CAT-0011-006', '1.0'),
  ('76915c53-f94f-4841-8447-a495db7b575c'::uuid, '15318dab-fe7e-45c2-86a4-af3777f41f51'::uuid, 'المشروبات:مركزات ومساحيق المشروبات', 'Beverages:Drink Concentrates & Powders', 'cat-0011-007-beverages-drink-concentrates-powders', true, 191, true, 'CAT-0011-007', '1.0'),
  ('d52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, NULL::uuid, 'القهوة والشاي', 'Coffee & Tea', 'cat-0012-coffee-tea', true, 192, true, 'CAT-0012', '1.0'),
  ('fc018d84-3dba-485f-80d8-5a0da9f67e2c'::uuid, 'd52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, 'القهوة والشاي:القهوة العربية', 'Coffee & Tea:Arabic Coffee', 'cat-0012-001-coffee-tea-arabic-coffee', true, 193, true, 'CAT-0012-001', '1.0'),
  ('fde6af42-7dd2-4258-8290-f90444c8718c'::uuid, 'd52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, 'القهوة والشاي:القهوة المطحونة وحبوب القهوة', 'Coffee & Tea:Ground & Whole Bean Coffee', 'cat-0012-002-coffee-tea-ground-whole-bean-coffee', true, 194, true, 'CAT-0012-002', '1.0'),
  ('1347b6a2-1cd5-476e-8bd0-772f4fe4d65a'::uuid, 'd52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, 'القهوة والشاي:القهوة سريعة التحضير', 'Coffee & Tea:Instant Coffee', 'cat-0012-003-coffee-tea-instant-coffee', true, 195, true, 'CAT-0012-003', '1.0'),
  ('177b3bab-991d-4450-81a5-e598bd13ffca'::uuid, 'd52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, 'القهوة والشاي:كبسولات القهوة', 'Coffee & Tea:Coffee Capsules', 'cat-0012-004-coffee-tea-coffee-capsules', true, 196, true, 'CAT-0012-004', '1.0'),
  ('0b5443ad-424d-4e22-8e39-4fd2eeba32fd'::uuid, 'd52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, 'القهوة والشاي:الشاي', 'Coffee & Tea:Tea', 'cat-0012-005-coffee-tea-tea', true, 197, true, 'CAT-0012-005', '1.0'),
  ('c265bfae-1c53-49ab-8aa3-a59769f908e7'::uuid, 'd52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, 'القهوة والشاي:منقوع الأعشاب', 'Coffee & Tea:Herbal Infusions', 'cat-0012-006-coffee-tea-herbal-infusions', true, 198, true, 'CAT-0012-006', '1.0'),
  ('ccffaaea-0f1c-4a83-8402-55cfbc366972'::uuid, 'd52a5137-5e2f-4a1a-8ddf-934757e1ce2e'::uuid, 'القهوة والشاي:مبيضات القهوة', 'Coffee & Tea:Coffee Creamers', 'cat-0012-007-coffee-tea-coffee-creamers', true, 199, true, 'CAT-0012-007', '1.0'),
  ('e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, NULL::uuid, 'التنظيف المنزلي', 'Household Cleaning', 'cat-0013-household-cleaning', true, 200, true, 'CAT-0013', '1.0'),
  ('601e43d5-748b-4790-8409-fa85e8141443'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:منظفات الغسيل', 'Household Cleaning:Laundry Detergents', 'cat-0013-001-household-cleaning-laundry-detergents', true, 201, true, 'CAT-0013-001', '1.0'),
  ('718fd91e-cfe9-4924-8f2d-dcadacefc9f9'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:منعمات الأقمشة', 'Household Cleaning:Fabric Softeners', 'cat-0013-002-household-cleaning-fabric-softeners', true, 202, true, 'CAT-0013-002', '1.0'),
  ('91b256c3-d9b8-4d48-88ab-029448d606c0'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:المبيضات ومزيلات البقع', 'Household Cleaning:Bleach & Stain Removers', 'cat-0013-003-household-cleaning-bleach-stain-removers', true, 203, true, 'CAT-0013-003', '1.0'),
  ('5e2fcf1b-a450-4979-8890-654d771dd17e'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:منتجات غسل الصحون', 'Household Cleaning:Dishwashing Products', 'cat-0013-004-household-cleaning-dishwashing-products', true, 204, true, 'CAT-0013-004', '1.0'),
  ('9ad9ac26-2da0-48de-84bb-428e0ef3a804'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:منظفات الأسطح', 'Household Cleaning:Surface Cleaners', 'cat-0013-005-household-cleaning-surface-cleaners', true, 205, true, 'CAT-0013-005', '1.0'),
  ('996e63ac-00a4-4ad1-88ac-5da4cad660c8'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:المطهرات', 'Household Cleaning:Disinfectants', 'cat-0013-006-household-cleaning-disinfectants', true, 206, true, 'CAT-0013-006', '1.0'),
  ('b45b6f62-7691-40f2-81bb-77ee6e678c22'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:معطرات الجو', 'Household Cleaning:Air Fresheners', 'cat-0013-007-household-cleaning-air-fresheners', true, 207, true, 'CAT-0013-007', '1.0'),
  ('46ce5a9d-f1e4-4cb7-8af7-26132085af34'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:أدوات التنظيف', 'Household Cleaning:Cleaning Tools', 'cat-0013-008-household-cleaning-cleaning-tools', true, 208, true, 'CAT-0013-008', '1.0'),
  ('a7af6024-cc70-48c1-86c2-d0d2f0ca79f5'::uuid, 'e824e389-de4b-48cd-89e4-19a7d435bcd5'::uuid, 'التنظيف المنزلي:مكافحة الآفات والحشرات', 'Household Cleaning:Pest Control', 'cat-0013-009-household-cleaning-pest-control', true, 209, true, 'CAT-0013-009', '1.0'),
  ('34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, NULL::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد', 'Paper & Disposable Products', 'cat-0014-paper-disposable-products', true, 210, true, 'CAT-0014', '1.0'),
  ('5a5c8039-a7b0-444a-8834-de65307b4574'::uuid, '34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد:مناديل الوجه', 'Paper & Disposable Products:Facial Tissues', 'cat-0014-001-paper-disposable-products-facial-tissues', true, 211, true, 'CAT-0014-001', '1.0'),
  ('85d41aac-d888-42ad-85eb-7b9ee6d074ca'::uuid, '34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد:ورق الحمام', 'Paper & Disposable Products:Toilet Paper', 'cat-0014-002-paper-disposable-products-toilet-paper', true, 212, true, 'CAT-0014-002', '1.0'),
  ('cfa2a381-7866-40c4-8b36-9c50a72bfbec'::uuid, '34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد:مناشف المطبخ الورقية', 'Paper & Disposable Products:Kitchen Towels', 'cat-0014-003-paper-disposable-products-kitchen-towels', true, 213, true, 'CAT-0014-003', '1.0'),
  ('fd69175c-f606-4dd9-8ae5-3dc6058f705b'::uuid, '34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد:مناديل المائدة', 'Paper & Disposable Products:Napkins', 'cat-0014-004-paper-disposable-products-napkins', true, 214, true, 'CAT-0014-004', '1.0'),
  ('e8241e0d-d91b-4a9f-8b8a-e6d68b6e14e2'::uuid, '34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد:أكياس النفايات', 'Paper & Disposable Products:Garbage Bags', 'cat-0014-005-paper-disposable-products-garbage-bags', true, 215, true, 'CAT-0014-005', '1.0'),
  ('f5efea2f-976f-4f41-8b00-4807c3d1fb11'::uuid, '34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد:أغلفة الطعام ورقائق الألمنيوم', 'Paper & Disposable Products:Food Wraps & Foils', 'cat-0014-006-paper-disposable-products-food-wraps-foils', true, 216, true, 'CAT-0014-006', '1.0'),
  ('29e0d8a6-e125-47e2-8e13-786640372c01'::uuid, '34d20d2c-91c2-4aad-8b29-027fe6c71609'::uuid, 'المنتجات الورقية ومستلزمات الاستخدام الواحد:أدوات المائدة أحادية الاستخدام', 'Paper & Disposable Products:Disposable Tableware', 'cat-0014-007-paper-disposable-products-disposable-tableware', true, 217, true, 'CAT-0014-007', '1.0'),
  ('3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, NULL::uuid, 'العناية الشخصية والجمال', 'Personal Care & Beauty', 'cat-0015-personal-care-beauty', true, 218, true, 'CAT-0015', '1.0'),
  ('7a958cd8-98fd-4981-8d18-97cd6b46b27c'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:العناية بالشعر', 'Personal Care & Beauty:Hair Care', 'cat-0015-001-personal-care-beauty-hair-care', true, 219, true, 'CAT-0015-001', '1.0'),
  ('9975fbd2-cf1e-49f3-8042-c7107f1c3073'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:العناية بالبشرة', 'Personal Care & Beauty:Skin Care', 'cat-0015-002-personal-care-beauty-skin-care', true, 220, true, 'CAT-0015-002', '1.0'),
  ('13eb5550-0845-4ef0-83ea-ee709251a840'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:العناية بالفم والأسنان', 'Personal Care & Beauty:Oral Care', 'cat-0015-003-personal-care-beauty-oral-care', true, 221, true, 'CAT-0015-003', '1.0'),
  ('283b231d-4b5b-460e-8b18-64deb44edf79'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:غسول الجسم والصابون', 'Personal Care & Beauty:Body Wash & Soap', 'cat-0015-004-personal-care-beauty-body-wash-soap', true, 222, true, 'CAT-0015-004', '1.0'),
  ('e7d523fc-9d0b-4502-8fd6-204271fc79e7'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:مزيلات العرق', 'Personal Care & Beauty:Deodorants', 'cat-0015-005-personal-care-beauty-deodorants', true, 223, true, 'CAT-0015-005', '1.0'),
  ('d040a352-715d-40e8-8077-f077ef1661e3'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:الحلاقة والعناية الشخصية', 'Personal Care & Beauty:Shaving & Grooming', 'cat-0015-006-personal-care-beauty-shaving-grooming', true, 224, true, 'CAT-0015-006', '1.0'),
  ('40ecdd2c-a9e8-42eb-8efb-fe97e45e7dd6'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:العناية النسائية', 'Personal Care & Beauty:Feminine Care', 'cat-0015-007-personal-care-beauty-feminine-care', true, 225, true, 'CAT-0015-007', '1.0'),
  ('fc3c7e93-f98e-4a54-89a4-af86f9b19cb1'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:مستحضرات التجميل', 'Personal Care & Beauty:Cosmetics', 'cat-0015-008-personal-care-beauty-cosmetics', true, 226, true, 'CAT-0015-008', '1.0'),
  ('162ac15e-9227-4fd9-8a9b-a8c98aa33ca5'::uuid, '3397e56f-400c-40d9-88d1-292f5f25894e'::uuid, 'العناية الشخصية والجمال:العطور', 'Personal Care & Beauty:Fragrances', 'cat-0015-009-personal-care-beauty-fragrances', true, 227, true, 'CAT-0015-009', '1.0'),
  ('a129d7bb-c009-4307-8d8a-46ca103d7350'::uuid, NULL::uuid, 'العناية بالأطفال', 'Baby & Child Care', 'cat-0016-baby-child-care', true, 228, false, 'CAT-0016', '1.0'),
  ('10f3bee0-9ea7-43f5-8a9d-0f7af2187b46'::uuid, 'a129d7bb-c009-4307-8d8a-46ca103d7350'::uuid, 'العناية بالأطفال:الحفاضات', 'Baby & Child Care:Diapers', 'cat-0016-001-baby-child-care-diapers', true, 229, false, 'CAT-0016-001', '1.0'),
  ('d348d21c-dd4d-4e1f-85e7-90b037fd14fe'::uuid, 'a129d7bb-c009-4307-8d8a-46ca103d7350'::uuid, 'العناية بالأطفال:مناديل الأطفال المبللة', 'Baby & Child Care:Baby Wipes', 'cat-0016-002-baby-child-care-baby-wipes', true, 230, false, 'CAT-0016-002', '1.0'),
  ('cddc1155-cfff-4a91-8df0-ad6059abcf19'::uuid, 'a129d7bb-c009-4307-8d8a-46ca103d7350'::uuid, 'العناية بالأطفال:حليب الرضع', 'Baby & Child Care:Infant Formula', 'cat-0016-003-baby-child-care-infant-formula', true, 231, false, 'CAT-0016-003', '1.0'),
  ('37fc159e-930b-4dc4-8b88-0aba8449e487'::uuid, 'a129d7bb-c009-4307-8d8a-46ca103d7350'::uuid, 'العناية بالأطفال:أغذية الأطفال', 'Baby & Child Care:Baby Food', 'cat-0016-004-baby-child-care-baby-food', true, 232, false, 'CAT-0016-004', '1.0'),
  ('d0e17c51-c483-4b92-8214-60dab01b419d'::uuid, 'a129d7bb-c009-4307-8d8a-46ca103d7350'::uuid, 'العناية بالأطفال:منتجات العناية بالأطفال', 'Baby & Child Care:Baby Care Products', 'cat-0016-005-baby-child-care-baby-care-products', true, 233, false, 'CAT-0016-005', '1.0'),
  ('0d6db26a-85b7-4b97-857a-795052af7211'::uuid, 'a129d7bb-c009-4307-8d8a-46ca103d7350'::uuid, 'العناية بالأطفال:مستلزمات الرضاعة والتغذية', 'Baby & Child Care:Feeding Accessories', 'cat-0016-006-baby-child-care-feeding-accessories', true, 234, false, 'CAT-0016-006', '1.0'),
  ('55f96f16-536e-411d-85cd-8f9b98b9ad87'::uuid, NULL::uuid, 'العناية بالحيوانات الأليفة', 'Pet Care', 'cat-0017-pet-care', true, 235, false, 'CAT-0017', '1.0'),
  ('3696edb7-0214-4022-825b-f04787548aca'::uuid, '55f96f16-536e-411d-85cd-8f9b98b9ad87'::uuid, 'العناية بالحيوانات الأليفة:أغذية القطط', 'Pet Care:Cat Food', 'cat-0017-001-pet-care-cat-food', true, 236, false, 'CAT-0017-001', '1.0'),
  ('d6190ee8-c010-4dce-8a76-9b75eb34522d'::uuid, '55f96f16-536e-411d-85cd-8f9b98b9ad87'::uuid, 'العناية بالحيوانات الأليفة:أغذية الكلاب', 'Pet Care:Dog Food', 'cat-0017-002-pet-care-dog-food', true, 237, false, 'CAT-0017-002', '1.0'),
  ('1b12f7c3-40ed-4699-8715-a2d1ceff4294'::uuid, '55f96f16-536e-411d-85cd-8f9b98b9ad87'::uuid, 'العناية بالحيوانات الأليفة:أغذية الحيوانات الأليفة الأخرى', 'Pet Care:Other Pet Food', 'cat-0017-003-pet-care-other-pet-food', true, 238, false, 'CAT-0017-003', '1.0'),
  ('e17b23ae-8dab-4f2f-8c93-32b0be3b06b9'::uuid, '55f96f16-536e-411d-85cd-8f9b98b9ad87'::uuid, 'العناية بالحيوانات الأليفة:رمل وفرشة الحيوانات الأليفة', 'Pet Care:Pet Litter', 'cat-0017-004-pet-care-pet-litter', true, 239, false, 'CAT-0017-004', '1.0'),
  ('f99a5c17-b4db-4502-836e-3862c07b89a1'::uuid, '55f96f16-536e-411d-85cd-8f9b98b9ad87'::uuid, 'العناية بالحيوانات الأليفة:مستلزمات الحيوانات الأليفة', 'Pet Care:Pet Accessories', 'cat-0017-005-pet-care-pet-accessories', true, 240, false, 'CAT-0017-005', '1.0'),
  ('39649f4d-9437-482d-82b6-cd491be7d469'::uuid, NULL::uuid, 'الصحة والعافية', 'Health & Wellness', 'cat-0018-health-wellness', true, 241, false, 'CAT-0018', '1.0'),
  ('068e6a0d-0ef6-4ba3-80b3-4b44b7ba0cc9'::uuid, '39649f4d-9437-482d-82b6-cd491be7d469'::uuid, 'الصحة والعافية:الفيتامينات والمكملات الغذائية', 'Health & Wellness:Vitamins & Supplements', 'cat-0018-001-health-wellness-vitamins-supplements', true, 242, false, 'CAT-0018-001', '1.0'),
  ('f7e1dafd-a5df-4ad2-84be-7d8edb463c2a'::uuid, '39649f4d-9437-482d-82b6-cd491be7d469'::uuid, 'الصحة والعافية:الإسعافات الأولية', 'Health & Wellness:First Aid', 'cat-0018-002-health-wellness-first-aid', true, 243, false, 'CAT-0018-002', '1.0'),
  ('6f192b86-44d8-4586-8465-a8d28f947a1f'::uuid, '39649f4d-9437-482d-82b6-cd491be7d469'::uuid, 'الصحة والعافية:المستلزمات الصحية', 'Health & Wellness:Health Accessories', 'cat-0018-003-health-wellness-health-accessories', true, 244, false, 'CAT-0018-003', '1.0'),
  ('78cc26d1-8c86-41e4-88b3-a7928070ac41'::uuid, '39649f4d-9437-482d-82b6-cd491be7d469'::uuid, 'الصحة والعافية:منتجات سلس البول للبالغين', 'Health & Wellness:Adult Incontinence', 'cat-0018-004-health-wellness-adult-incontinence', true, 245, false, 'CAT-0018-004', '1.0'),
  ('e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, NULL::uuid, 'المنزل والمطبخ', 'Home & Kitchen', 'cat-0019-home-kitchen', true, 246, false, 'CAT-0019', '1.0'),
  ('54680b41-4a46-4ed5-831e-88a2935c7c94'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:أواني الطبخ', 'Home & Kitchen:Cookware', 'cat-0019-001-home-kitchen-cookware', true, 247, false, 'CAT-0019-001', '1.0'),
  ('7dee5b73-391e-41ff-8bb5-2ed102c86abf'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:أدوات المائدة', 'Home & Kitchen:Tableware', 'cat-0019-002-home-kitchen-tableware', true, 248, false, 'CAT-0019-002', '1.0'),
  ('5d54e4a2-da93-4924-8e0d-104487bbb64f'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:أدوات المطبخ', 'Home & Kitchen:Kitchen Utensils', 'cat-0019-003-home-kitchen-kitchen-utensils', true, 249, false, 'CAT-0019-003', '1.0'),
  ('33fe931c-0005-4dc8-8c2b-7ef21cf48ad9'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:حفظ الطعام', 'Home & Kitchen:Food Storage', 'cat-0019-004-home-kitchen-food-storage', true, 250, false, 'CAT-0019-004', '1.0'),
  ('3d4840dd-cb0c-4fd5-8aba-d5b2a68367e4'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:التخزين المنزلي', 'Home & Kitchen:Home Storage', 'cat-0019-005-home-kitchen-home-storage', true, 251, false, 'CAT-0019-005', '1.0'),
  ('baf1362b-11b9-46be-8a72-df086cbdf66a'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:المفروشات والمنسوجات', 'Home & Kitchen:Bedding & Textiles', 'cat-0019-006-home-kitchen-bedding-textiles', true, 252, false, 'CAT-0019-006', '1.0'),
  ('5c8c411c-41a0-42d3-8283-5dd2f3793fb1'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:مستلزمات الحمام', 'Home & Kitchen:Bathroom Accessories', 'cat-0019-007-home-kitchen-bathroom-accessories', true, 253, false, 'CAT-0019-007', '1.0'),
  ('23f1935f-5b67-43a6-8dfa-cf4d97aa3111'::uuid, 'e7f2d631-f469-4ea5-87d3-9c98c4bd033c'::uuid, 'المنزل والمطبخ:الأثاث والديكور', 'Home & Kitchen:Furniture & Decor', 'cat-0019-008-home-kitchen-furniture-decor', true, 254, false, 'CAT-0019-008', '1.0'),
  ('16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, NULL::uuid, 'الإلكترونيات والأجهزة الكهربائية', 'Electronics & Appliances', 'cat-0020-electronics-appliances', true, 255, false, 'CAT-0020', '1.0'),
  ('ad67960d-f621-4951-84c5-c58c33fddfcc'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:أجهزة التلفزيون', 'Electronics & Appliances:Televisions', 'cat-0020-001-electronics-appliances-televisions', true, 256, false, 'CAT-0020-001', '1.0'),
  ('d9a68faf-1ec0-45e2-868e-38264ee2a758'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:الهواتف والأجهزة اللوحية', 'Electronics & Appliances:Mobile Phones & Tablets', 'cat-0020-002-electronics-appliances-mobile-phones-tablets', true, 257, false, 'CAT-0020-002', '1.0'),
  ('a2e20c61-7376-4f68-8be8-8cd7decdebdd'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:الحواسيب وملحقاتها', 'Electronics & Appliances:Computers & Accessories', 'cat-0020-003-electronics-appliances-computers-accessories', true, 258, false, 'CAT-0020-003', '1.0'),
  ('a959de3d-7c53-4507-8e79-a3832c63fdb5'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:أجهزة الصوت والصورة', 'Electronics & Appliances:Audio & Video', 'cat-0020-004-electronics-appliances-audio-video', true, 259, false, 'CAT-0020-004', '1.0'),
  ('50d88e64-c1c3-4c01-8505-773f545d7fbf'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:الثلاجات والمجمدات', 'Electronics & Appliances:Refrigerators & Freezers', 'cat-0020-005-electronics-appliances-refrigerators-freezers', true, 260, false, 'CAT-0020-005', '1.0'),
  ('2a066264-722b-401b-8546-0b50d3c9048b'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:الغسالات', 'Electronics & Appliances:Washing Machines', 'cat-0020-006-electronics-appliances-washing-machines', true, 261, false, 'CAT-0020-006', '1.0'),
  ('85d32ce5-1392-4123-8f4d-23beb57b7cff'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:المكيفات والمراوح', 'Electronics & Appliances:Air Conditioners & Fans', 'cat-0020-007-electronics-appliances-air-conditioners-fans', true, 262, false, 'CAT-0020-007', '1.0'),
  ('56a3f08c-84d2-4286-8e1b-6615a83a4ee5'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:أجهزة المطبخ الصغيرة', 'Electronics & Appliances:Small Kitchen Appliances', 'cat-0020-008-electronics-appliances-small-kitchen-appliances', true, 263, false, 'CAT-0020-008', '1.0'),
  ('612077f4-ebb0-4f2c-8eec-01b0a6dddee0'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:المكانس الكهربائية', 'Electronics & Appliances:Vacuum Cleaners', 'cat-0020-009-electronics-appliances-vacuum-cleaners', true, 264, false, 'CAT-0020-009', '1.0'),
  ('296f17d0-f272-4986-8f6e-aca8e3258054'::uuid, '16a7dda1-8dd4-4873-8f47-8dd012cece7e'::uuid, 'الإلكترونيات والأجهزة الكهربائية:الملحقات الكهربائية', 'Electronics & Appliances:Electrical Accessories', 'cat-0020-010-electronics-appliances-electrical-accessories', true, 265, false, 'CAT-0020-010', '1.0'),
  ('6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, NULL::uuid, 'السلع العامة', 'General Merchandise', 'cat-0021-general-merchandise', true, 266, false, 'CAT-0021', '1.0'),
  ('329fc159-e928-4035-8a10-dc999f5a1982'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:الملابس والأحذية', 'General Merchandise:Clothing & Footwear', 'cat-0021-001-general-merchandise-clothing-footwear', true, 267, false, 'CAT-0021-001', '1.0'),
  ('a8744448-77c2-45dc-89fd-f75ec38fdc26'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:القرطاسية والمستلزمات المدرسية', 'General Merchandise:Stationery & School Supplies', 'cat-0021-002-general-merchandise-stationery-school-supplies', true, 268, false, 'CAT-0021-002', '1.0'),
  ('8095457d-b8be-430f-87d5-8109d53d6452'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:الألعاب', 'General Merchandise:Toys & Games', 'cat-0021-003-general-merchandise-toys-games', true, 269, false, 'CAT-0021-003', '1.0'),
  ('8eaba09b-7330-4715-8a62-ec869008314f'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:الرياضة واللياقة', 'General Merchandise:Sports & Fitness', 'cat-0021-004-general-merchandise-sports-fitness', true, 270, false, 'CAT-0021-004', '1.0'),
  ('911f0f4b-0f86-4f0e-854f-d1f0aa1a3ca9'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:ملحقات السيارات', 'General Merchandise:Automotive Accessories', 'cat-0021-005-general-merchandise-automotive-accessories', true, 271, false, 'CAT-0021-005', '1.0'),
  ('cfb221f2-1b39-47d6-8bc9-0991265a70fd'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:الأدوات ومستلزمات الصيانة', 'General Merchandise:Tools & Hardware', 'cat-0021-006-general-merchandise-tools-hardware', true, 272, false, 'CAT-0021-006', '1.0'),
  ('11b6d140-020e-409f-8fa3-2493de612e4f'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:الحدائق والمستلزمات الخارجية', 'General Merchandise:Garden & Outdoor', 'cat-0021-007-general-merchandise-garden-outdoor', true, 273, false, 'CAT-0021-007', '1.0'),
  ('e3b4908f-c12f-401c-8730-eb74b7214924'::uuid, '6b81afb9-9d5a-48fa-84a3-f01836cd375e'::uuid, 'السلع العامة:مستلزمات السفر', 'General Merchandise:Travel Accessories', 'cat-0021-008-general-merchandise-travel-accessories', true, 274, false, 'CAT-0021-008', '1.0')
ON CONFLICT (id) DO UPDATE SET
  parent_id = EXCLUDED.parent_id,
  name_ar = EXCLUDED.name_ar,
  name_en = EXCLUDED.name_en,
  taxonomy_id = EXCLUDED.taxonomy_id,
  taxonomy_version = EXCLUDED.taxonomy_version,
  updated_at = now();

-- 2. Products: WPR v2.0 identity & provenance columns
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS identity_type text,
  ADD COLUMN IF NOT EXISTS identity_quality text,
  ADD COLUMN IF NOT EXISTS model_number text,
  ADD COLUMN IF NOT EXISTS package_form text,
  ADD COLUMN IF NOT EXISTS packaging_type text,
  ADD COLUMN IF NOT EXISTS resolution_source text,
  ADD COLUMN IF NOT EXISTS resolution_batch_id text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_products_identity_type') THEN
    ALTER TABLE public.products
      ADD CONSTRAINT chk_products_identity_type
      CHECK (identity_type IS NULL OR identity_type = ANY (ARRAY['packaged_product'::text, 'generic_product'::text, 'non_grocery_product'::text]));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_products_identity_quality') THEN
    ALTER TABLE public.products
      ADD CONSTRAINT chk_products_identity_quality
      CHECK (identity_quality IS NULL OR identity_quality = ANY (ARRAY['supported'::text, 'provisional'::text]));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_products_packaging_type') THEN
    ALTER TABLE public.products
      ADD CONSTRAINT chk_products_packaging_type
      CHECK (packaging_type IS NULL OR packaging_type = ANY (ARRAY['individual'::text, 'manufacturer_multipack'::text, 'manufacturer_bonus'::text, 'unknown'::text, 'not_applicable'::text]));
  END IF;
END $$;

-- 3. Offers: WPR v2.0 association quality & resolution provenance
ALTER TABLE public.offers
  ADD COLUMN IF NOT EXISTS association_quality text,
  ADD COLUMN IF NOT EXISTS resolution_scope text,
  ADD COLUMN IF NOT EXISTS resolution_coverage text,
  ADD COLUMN IF NOT EXISTS exact_identity_candidate boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS resolution_batch_id text,
  ADD COLUMN IF NOT EXISTS resolution_operation_id uuid,
  ADD COLUMN IF NOT EXISTS source_identity_correction text,
  ADD COLUMN IF NOT EXISTS approved_taxonomy_id text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_association_quality') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_association_quality
      CHECK (association_quality IS NULL OR association_quality = ANY (ARRAY['supported'::text, 'likely'::text]));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_resolution_scope') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_resolution_scope
      CHECK (resolution_scope IS NULL OR resolution_scope = ANY (ARRAY['single'::text, 'assortment'::text, 'bundle'::text, 'unknown'::text]));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_resolution_coverage') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_resolution_coverage
      CHECK (resolution_coverage IS NULL OR resolution_coverage = ANY (ARRAY['complete'::text, 'partial'::text]));
  END IF;
END $$;

-- 4. Durable WPR Resolution Batch & Import Audit Tables (service_role only via RLS)
CREATE TABLE IF NOT EXISTS public.wpr_resolution_batches (
  batch_id text PRIMARY KEY,
  extraction_session_id text NOT NULL,
  batch_version integer DEFAULT 1 NOT NULL,
  schema_version text DEFAULT 'wifran.product_resolution.input/1.0'::text NOT NULL,
  taxonomy_version text DEFAULT '1.0'::text NOT NULL,
  taxonomy_sha256 text NOT NULL,
  input_archive_sha256 text NOT NULL,
  normalized_offers_sha256 text NOT NULL,
  catalog_sha256 text NOT NULL,
  catalog_snapshot_sha256 text NOT NULL,
  offer_count integer NOT NULL CHECK (offer_count > 0),
  expected_offer_ids jsonb NOT NULL,
  status text DEFAULT 'exported'::text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.wpr_resolution_imports (
  import_operation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id text NOT NULL REFERENCES public.wpr_resolution_batches(batch_id) ON DELETE RESTRICT,
  extraction_session_id text NOT NULL,
  result_sha256 text NOT NULL,
  schema_version text DEFAULT 'wifran.product_resolution.output/2.0'::text NOT NULL,
  status text DEFAULT 'validated'::text NOT NULL,
  reconciled_summary jsonb DEFAULT '{}'::jsonb NOT NULL,
  imported_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT uq_wpr_import_batch_hash UNIQUE (batch_id, result_sha256)
);

ALTER TABLE public.wpr_resolution_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wpr_resolution_imports ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'wpr_resolution_batches' AND policyname = 'wpr_resolution_batches_service_only'
  ) THEN
    CREATE POLICY wpr_resolution_batches_service_only
      ON public.wpr_resolution_batches
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'wpr_resolution_imports' AND policyname = 'wpr_resolution_imports_service_only'
  ) THEN
    CREATE POLICY wpr_resolution_imports_service_only
      ON public.wpr_resolution_imports
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

REVOKE ALL ON TABLE public.wpr_resolution_batches FROM anon, authenticated;
REVOKE ALL ON TABLE public.wpr_resolution_imports FROM anon, authenticated;
GRANT ALL ON TABLE public.wpr_resolution_batches TO service_role;
GRANT ALL ON TABLE public.wpr_resolution_imports TO service_role;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id)
    VALUES ('022_wifran_product_resolution_v2.sql')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;

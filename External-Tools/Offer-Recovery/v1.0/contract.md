# Proposed WOR 1.0 integration contract

This is a standalone recovery proposal protocol. The existing WPR output contract is unchanged. The Exporter translates current application fields into this envelope. The Importer must validate the proposal and merge only accepted corrections via a separate recovery overlay. It must not rewrite WPR validatedOfferIds or original artifacts.

## Input ZIP

Exactly one root `manifest.json`, `candidates.json`, `catalog.json`, `taxonomy.json`, plus referenced images. No secrets, SQL, executables or absolute local paths. Deduplicate identical full pages by path. Include full offer crops (not product-only crops) and preferably original page images for ambiguous cards. Export only remaining non-ready genuine candidates; do not export confidently excluded non-items unless their exclusion itself is uncertain. Include titleless/non-exportable records and genuine unresolved items. Each source record appears once. Missing images are explicit and must not silently remove a candidate.

`manifest.json` object:

- `schema_version`: `wifran.offer_recovery.input/1.0`
- `batch_id`, `recovery_id`: nonempty strings; unique recovery job ID
- `snapshot`: object with `extraction_session_id`, `catalog_epoch_id` (strings), `reset_generation` (nonnegative integer), `state_sha256` (64 lowercase hex). State digest is computed by Exporter over the finalized source revisions, WPR reconciliation, metadata, catalog/taxonomy snapshot and policy version used by the export. Importer recomputes/rechecks snapshot and rejects stale data; the skill echoes it unchanged.
- `files`: mapping of every ZIP member except manifest.json to SHA-256 of exact file bytes. Include the three JSON files and all referenced images.
- `enums`: nonempty arrays `price_basis`, `sale_unit_type`, `promo_mechanic`, `measurement_unit` containing only supported application/DB codes for proposed replacement facts. The exporter supplies these exact codes, not inferred values. Unknown optional units/mechanics can be null as specified below. Map them to the active schema without losing semantics.

`candidates.json`: array of records:

- `id`: unique stable source-record key (normally batchOfferKey, including decomposed suffix when present); `source_offer_id`, `leaflet_id`, `source_document_id`, `source_anchor` strings; `page_number` positive integer; `revision_sha256` hash of the precise current candidate/reconciliation/evidence version (exporter-defined deterministic digest).
- `issues`: list of human/technical reason strings; `current_offer`: full current staged/unified offer including raw canonical and normalized facts, metadata and provenance; `resolution`: current WPR reconciled decision, or null for non-exported/unresolved records. Never omit evidence just because a record is quarantined.
- `parts`: array of `{ "id": "<stable source sub-item or price-group ID>", "evidence": <object containing original structured facts> }`. Use `[]` when only the whole record exists. IDs are unique within that candidate; `whole` is reserved. Export independently priced sub-items/groups and source order; also include all known shared-price variants. A part may be a group of variants sharing the same price. Do not imply one price applies to independent groups.
- `images`: array of `{ "path": "evidence/relative/path.webp", "kind": "offer_crop" | "page" }`. Every image path belongs to that candidate and is listed in manifest files. Optional `context` object can contain additional raw page/card evidence, related ready offer summaries, verified leaflet dates and scope. Avoid unrelated pages or private credentials.

`catalog.json`: array `{ "ref": "P:<permanent ID>" | "S:<unique reconciled staged reference>", "product": <WPR identity fields and evidence> }`. Include the existing and staged candidates for each record and a deduplicated relevant catalog snapshot; include WPR's reconciled canonical ref mapping so original session-scoped NEW IDs never collide. Include alternative candidates where useful. Skill may reuse only exported references; importer rechecks existence, compatibility and duplicates in live catalog. A missing reference is not permission to invent it. The staged ref is not a DB ID.

`taxonomy.json`: array `{ "id": "CAT-...", "is_leaf": true|false, "name_en": "...", "name_ar": "..." }`, containing approved active taxonomy nodes. Only leaf IDs may be assigned. `catalog` and `taxonomy` remain authoritative snapshots, not new facts.

## Output JSON

Top-level object (no extra top-level fields):

```
{
  "schema_version": "wifran.offer_recovery.output/1.0",
  "batch_id": "<echo>",
  "recovery_id": "<echo>",
  "input_archive_sha256": "<SHA256 of original ZIP bytes>",
  "snapshot": {"extraction_session_id":"...","catalog_epoch_id":"...","reset_generation":3,"state_sha256":"..."},
  "job_status": "complete",
  "new_products": [],
  "decisions": []
}
```

`job_status` is `in_progress` only for a checkpoint, rejected on final import.

Every decision has exactly `id`, `revision_sha256`, `action`, `reason`, `evidence`, `offers`, `review_question`. Echo candidate id/revision exactly. `reason` is a short plain-language explanation. `evidence` is an array of `{ "path": "<candidate image path actually inspected>", "observation": "<what is visibly established>", "supports": ["price", "quantity", "identity", "disposition"] }` (use the relevant subset). Evidence paths may repeat across decisions for shared full pages. No invented evidence. For missing evidence, action review may have empty evidence. `review_question` is a specific nonempty operator question for review; otherwise null.

Action rules:

| Action | offers | Meaning |
|---|---|---|
| keep | [] | Current facts correct; stale/false validation flag, revalidate unchanged facts. Not forced approval. |
| correct | [one] | Proposed complete replacement commercial/identity facts. |
| split | [2 or more] | Complete set of independently priced children replacing the original candidate's commercial representation. |
| exclude | [] | Confirmed non-item only, preserve evidence and exclusion reason. |
| review | [] | Genuine unresolved question. Describe any safe suggested edit in reason; no automatic partial split. |

For non-review decisions, at least one actual visual evidence reference is required. For correct/split, include price and identity support. For exclude, include disposition support. For keep, demonstrate why existing facts are commercially valid; include price support. Every correct/split offer contains the following keys only:

- `source_parts`: nonempty list of part IDs. For a single unchanged card without parts, use `["whole"]`. A correct decision with parts may use `["whole"]` or all provided parts. A split must cover every provided part exactly once, with disjoint subsets (at least 2 provided parts; no `whole`). Do not generate stable IDs or omit a price group; importer derives durable child anchors from parent + verified source parts and detects overlap with already existing children. If visible parts are absent from the package, request review/export correction.
- `commercial`: a complete replacement snapshot, keys `title_en`, `title_ar` (both nonempty, reasonable bilingual labels), `offer_price` (positive finite SAR amount), `original_price` (null or >= offer_price, same basis), `price_basis` (supported enum), `sale_unit_type` (supported enum or null if unknown), `promo_mechanic` (supported enum or null), `inner_pack_count`, `each_size_value`, `each_size_unit`, `total_content_value`, `total_content_unit`, `retailer_checkout_multibuy_qty`, `factory_bonus_paid_qty`, `factory_bonus_free_qty`, `factory_bonus_extra_value`, `factory_bonus_extra_unit`, `is_indivisible_sale_unit`, `is_uniform_size_across_variants`. Use null for genuinely unknown/not applicable optional facts; count fields positive integers, measurement values positive finite numbers, paired units from manifest measurement_unit or both null, flags boolean or null. Do not fill unknown values from stale parent fields on split. `unit_price_policy`: `derive` or `suppress`. Never return numeric derived unit price. Preserve known commercial facts, and suppress if denominator is unsafe. Do not interpret or add loyalty, customer limits or currency fields.
- `identity`: `{ "scope": "single" | "assortment" | "bundle" | "unknown", "coverage": "complete" | "partial" | "unknown", "category": "<approved leaf>", "members": [{"ref":"<exported P:/S: or proposed R: ref>","quality":"supported"|"likely","source_parts":["<subset of the offer's source_parts>"]}] }`. One or more compatible members, one member for single scope. Members may share the same source part for a shared-price assortment. Do not claim complete coverage when not supported. Reuse refs and create new provisional definitions only when no compatible ref exists. A recovery result does not authorize confirmed exact comparisons. Extractor independently applies WPR v2.0 identity and comparison safeguards.

`new_products`: array of objects with `ref` (`R:...` unique within job, not permanent IDs), `name_en`, `name_ar`, `category` (approved leaf), `identity_type` (`packaged_product`, `generic_product`, `non_grocery_product` follow WPR vocabulary), `quality` (`supported` or `provisional`), `brand_en`, `brand_ar`, `variant_en`, `variant_ar`, `package_form`, `model`, `unbranded`, `size_value`, `size_unit`, `pack_count`, `packaging`, `sale_unit_type`, `attributes`. Names required; optional fields null when not evidenced, `unbranded` boolean, `attributes` object (only observed product facts). Match identity_type to current WPR policy during import; no new taxonomy/brand IDs. `size_unit` uses supported measurement enum; positive size/unit pair, positive integer pack_count or null. `sale_unit_type` from manifest enum or null. Do not encode retailer checkout promotions as intrinsic product characteristics. Reuse identical new refs across decisions; no unused definitions in final result.

## Integration obligations

Verify archive hash, schema, complete IDs, source revisions and epoch before accepting; validate all price/identity associations, facts and source-part completeness against current evidence independently of the skill. Import is previewable, atomic, idempotent and conflict-safe. Do not apply unsafe proposals just because structurally valid. Preserve immutable extraction and WPR files. Use an explicit audited recovery overlay per original source record, with parent-child mapping and supersession (not deletion). Bind publication to original WPR scope plus approved recovery overlay, so child records are not falsely treated as missing WPR decisions and parent/child duplicates cannot publish. Retain unresolved records with source metadata and crops. Re-run normal canonical validation, reconciliation, catalog deduplication, pricing, readiness and preflight. Require original operator publication authorization; no direct DB mutation on skill import. Report original record coverage separately from resulting offer count. Any incompatible enum, reference or unsafe decomposition fails to review, not to a guessed value.

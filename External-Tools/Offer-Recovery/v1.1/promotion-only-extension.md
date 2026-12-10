# WOR v1.1 promotion-only extension — proposed integration contract

## Status and version negotiation

Skill release v1.1 supports two wire protocols. The v1.0 contract in `contract.md` remains the baseline. This document proposes an additive v1.1 protocol; it is not a claim that the current Extractor supports it.

| Original ZIP manifest schema_version | Output schema_version | Promotion-only disposition |
|---|---|---|
| wifran.offer_recovery.input/1.0 | wifran.offer_recovery.output/1.0 | Tagged legacy `review` (see below) |
| wifran.offer_recovery.input/1.1 | wifran.offer_recovery.output/1.1 | Explicit `promotion_only` |

Do not change the original archive, its manifest, candidate revisions or snapshot. The skill chooses the protocol from the validated original ZIP. Existing v1.0 sessions, outputs and checkpoints remain valid; the Extractor must retain support for them. Do not submit a v1.1 result to an importer that only supports v1.0. Do not ask the operator to edit JSON or regenerate an existing recovery job merely to upgrade the protocol.

## Semantic delta

For a v1.1 archive, all input file structures, evidence references, catalog/taxonomy snapshots, commercial fields, identity rules, completeness rules and validation requirements of v1.0 remain unchanged. The schema_version strings above differ. The only new output action is `promotion_only`.

`promotion_only` means that the candidate represents a real advertisement, but the source does not establish an ordinary price-comparable product offer. It is a successful source-record disposition, not a failed extraction, a non-item, a deletion, an operator postponement or a priced publication candidate.

Use only when a second evidence pass establishes one of the following:

- `DISCOUNT_WITHOUT_PRICE`: a discount/savings campaign, including an up-to discount, without a usable absolute advertised price or enough explicit facts to compute one safely.
- `UNDEFINED_BASKET`: a basket/campaign amount is advertised, but the source does not define a fixed purchasable product or bundle whose price can be compared. A genuinely defined, priced bundle is not automatically promotion-only.

Do not use for an unreadable/cropped price, a missing extracted field where a price is visible, a real commercial contradiction, or a compound card with recoverable independent prices. Check available full-page evidence before concluding that no price is available. If material price groups remain unresolved, follow normal recovery/review rules; do not silently discard the groups. Optional unknown sizes, incomplete assortment membership and loyalty conditions do not justify this disposition.

The decision object retains exactly the seven existing keys:

```json
{
  "id": "<original candidate id>",
  "revision_sha256": "<original candidate revision>",
  "action": "promotion_only",
  "reason": "PROMOTION_ONLY:DISCOUNT_WITHOUT_PRICE | The source shows 20% off only and no base or final checkout price.",
  "evidence": [
    {
      "path": "<assigned full-offer crop actually inspected>",
      "observation": "<observed discount and absence of a comparable price>",
      "supports": ["price", "disposition"]
    },
    {
      "path": "<assigned source page actually inspected, if available>",
      "observation": "<relevant page context establishing no separate applicable price>",
      "supports": ["price", "disposition"]
    }
  ],
  "offers": [],
  "review_question": null
}
```

The two reason codes are exact, case-sensitive strings. Use `PROMOTION_ONLY:<code> | <plain-language source explanation>` in the existing reason field. Cite at least one actually inspected assigned image, including an offer crop and full page when each is available. Evidence must support both price/basis and disposition. Do not claim to have inspected unavailable material. No replacement offer or new catalog product is created solely for a promotion-only decision. The existing unused-new-product check still applies.

## Legacy v1.0 fallback

The v1.0 output action enum cannot express the new disposition. Preserve the original output schema and object keys. For an evidence-supported promotion-only candidate, return `action: "review"`, the same tagged reason, the same evidence, `offers: []`, and exactly this nonempty review_question:

`Retain this as a promotion-only record (no comparable advertised price)?`

This is a recommendation in the existing v1.0 fields, not a new v1.0 action. A v1.0 importer that does not understand the recommendation may still display it as a review. Do not claim automatic acceptance. The upgraded skill reports these separately from genuine unresolved commercial reviews. Previously imported v1.0 outputs remain unchanged. If an upgraded importer elects to recognize this tagged recommendation, it must apply the same evidence checks and retention policy as the explicit v1.1 action. Do not auto-classify arbitrary untagged review decisions based solely on missing price or a text keyword.

## Extractor implementation and acceptance (for Antigravity)

- Preserve legacy v1.0 import, existing jobs, snapshots, original artifacts and recovery overlays. Add support for the v1.1 schema pair only when both exporter and importer are ready. Do not rewrite original input or output JSON.
- A valid promotion-only decision must be source-bound, independently checked against current evidence, durably retained and accounted for through reload. Keep original advertisement facts, crops/pages, retailer, validity, geography, source anchor, disposition reason and audit provenance. Preserve discount or campaign amounts as evidence, not as fabricated prices or unit prices. No ordinary offer/product inserts are required; the MVP may retain the disposition locally without a DB schema change.
- Treat explicit v1.1 promotion-only decisions as resolved, not as operator reviews. Recognize legacy tagged reviews only if deliberately implemented and validated. Do not turn ambiguous or materially contradictory records into promotion-only merely to reach zero reviews. Preserve a route to targeted recovery/review if evidence contradicts the proposal.
- Count genuine reviews, promotion-only, excluded non-items, deliberate deferrals and superseded records separately. Report original source-record coverage and effective price-offer counts separately. Do not silently lose a record, create a fictitious priced offer or include promotion-only records in the price-comparable publication scope.
- Keep all existing stale-state, hash, source-revision, completeness, stable part, duplicate-prevention, product identity, commercial validation, atomic overlay and guarded publication safeguards. No automatic DB publication on import. No loyalty review or special non-member-price preference.
- Test valid and invalid cases, v1.0 backward compatibility, v1.1 version negotiation, rejected mismatched schemas, promotion-only evidence requirements, duplicate/missing decisions, no replacement offers, idempotency, persistence, snapshot drift, real missing-price recovery versus a price never advertised, undefined versus defined priced baskets, and publication exclusion/accounting.

The current 56-candidate pilot must not be rerun merely to adopt this protocol. Its already imported result and the R3 local classification layer should remain intact. Future jobs may use v1.1 after agreement and acceptance of this extension by the Extractor team.

import json
import os

pages_to_check = [
    (14, 'p014_009'),
    (19, 'p019_001'),
    (19, 'p019_009'),
    (24, 'p024_006'),
    (41, 'p041_003'),
    (50, 'p050_001'),
    (56, 'p056_007'),
]

for page, target_sub in pages_to_check:
    fname = f'Extracts/lulu-hypermarket-63803769-jeddah/hybrid_v3_results/page_{page}.v3.json'
    if not os.path.exists(fname):
        print(f"File {fname} not found")
        continue
    with open(fname, encoding='utf-8') as f:
        data = json.load(f)
    cards = data.get('pageResult', {}).get('reconciledCards', [])
    print(f"\n=======================================================")
    print(f"PAGE {page} — Looking for {target_sub} among {len(cards)} cards")
    for idx, c in enumerate(cards):
        cid = c.get('card_id') or c.get('id') or c.get('source_offer_id') or ''
        title_en = c.get('title_en') or c.get('titleEn') or c.get('product_name_en') or ''
        title_ar = c.get('title_ar') or c.get('titleAr') or c.get('product_name_ar') or ''
        brand = c.get('brand') or c.get('brand_en') or ''
        promo_price = c.get('promo_price') or c.get('promoPrice')
        orig_price = c.get('original_price') or c.get('originalPrice')
        
        # Check sub items if any
        sub_items = c.get('sub_items', [])
        
        if target_sub in cid or any(target_sub in str(s) for s in sub_items) or f"p{page:03d}" in cid:
            is_match = target_sub in cid
            flag = ">>> MATCH <<<" if is_match else "   "
            print(f"{flag} [{idx}] card_id: {cid}")
            print(f"      Title EN: {title_en}")
            print(f"      Title AR: {title_ar}")
            print(f"      Brand:    {brand}")
            print(f"      Prices:   promo={promo_price}, orig={orig_price}")
            if sub_items:
                print(f"      Sub-items count: {len(sub_items)}")
                for s in sub_items:
                    print(f"        - sub: id={s.get('id') or s.get('sub_item_id')}, title={s.get('title_en') or s.get('titleEn')}")

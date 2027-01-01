import asyncio
import hashlib
import json
import os
import re
import sys
from html import unescape as _html_unescape
from typing import List
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse, parse_qsl, urlencode, urlunparse
from playwright.async_api import async_playwright
from supabase import create_client

# =============================================================================
# NOTES (2026-10-22)
# - PHOTOS: scraped_inventory.photos (jsonb, added 2026-10-22) holds up to 20
#   gallery URLs per vehicle, hero first, each rewritten to the hi-res
#   width=1600 form. SRP cards only ever expose ONE photo, so after each SRP
#   page is extracted the scraper fetches every vehicle's VDP (raw HTML via
#   the browser context — DealerOn serves the full gallery server-side) and
#   harvests the gallery from the /inventoryphotos/<dealer>/<vin>/ip/N.jpg
#   sequence. image_url is kept equal to photos[0] for backward compat, and
#   the extension already flows `photos` through its select-* car fetch.
# - PRICE RULE (Matthew, 2026-10-22 15:36 EDT; supersedes the morning's
#   retail choice): store the ADVERTISED FINAL price (DealerOn's featured
#   "Moses Price" = retail - savings + doc fee), never the retail line.
#   Extraction keys off the featured-price element (.vehiclePricingHighlight-
#   Amount) and stack position (final total = last price row), not labels.
#   The VDP JSON-LD offers.price is that same final price and overrides the
#   SRP value when the VDP is fetched. Acceptance: Sentra -> 11222,
#   Tucson -> 11327.
# =============================================================================

# =============================================================================
# STAGED BUILD (2026-11-14) — usage-based trial model. *** NOT PUSHED ***
# Prepared for the usage5 graduation; the repo's luna-rebuild/scraper.py
# remains the staged-4-day version until Matthew approves the graduation
# ship (trial-start deploy + this scraper + app push, in that order —
# see trial-usage-model-spec-2026-11-14). Changes vs HEAD, all keyed
# off user_settings.trial_model == 'usage5' and all fail-open:
#   * _sync_cooldown_hours(): a usage trial (trial_model on the
#     settings row, which the job runner fetches with select *)
#     syncs at the Automate cadence (6h) from day 1, like app
#     phase "usage".
#   * _auto_post_filtered(): a usage trial's auto bucket (5) caps
#     the pass — confirmed auto successes (trial_usage.auto_used)
#     + live auto post rows; a spent bucket (or an elapsed trial
#     window) queues nothing. Every other account resolves exactly
#     as before.
# =============================================================================

SUPABASE_URL = os.environ.get("SUPABASE_URL") or "https://tdsipiltwajwhzgjsupx.supabase.co"
SUPABASE_KEY = os.environ.get("SUPABASE_KEY") or "sb_publishable_hkEU-TniEPk-ShSxBZQ-kQ_zGrDUC8w"

db = create_client(SUPABASE_URL, SUPABASE_KEY)

MAX_PAGES_PER_FEED = 500
MAX_SCROLL_ROUNDS = 40  # infinite-scroll harvest cap per page (2026-10-23)

# Test mode: SCRAPE_LIMIT caps how many vehicles are synced per user in one
# run (0 = no cap, normal production behavior). A capped run is a SAMPLE —
# it must never trigger the stale-inventory pass, because it deliberately
# did not see the dealer's whole lot.
try:
    SCRAPE_LIMIT = int(os.environ.get("SCRAPE_LIMIT") or 0)
except ValueError:
    SCRAPE_LIMIT = 0

# Sync modes (Matthew, 2026-10-23): a capped run belongs ONLY to the
# account-setup test phase. Every scrape_jobs row carries sync_mode:
# 'test' (setup, capped at TEST_SYNC_LIMIT so the dealer sees a fast
# proof) or 'full' (the Sync Inventory button once setup has succeeded
# — uncapped). When a run serves a pending job, the job's mode decides
# the cap and overrides the SCRAPE_LIMIT env, because the dispatch
# workflow passes its capped default (15) on every app-triggered run.
# Manual Actions runs with no pending job keep honoring the env input
# exactly as before (0 = the full refill Matthew runs by hand).
# 'postpass' (2026-11-05): a NO-CRAWL row left behind by a completed
# helper-side DWS sync (source_job_id -> that sync's row, which
# carries helper_seen_vins). The run that adopts it only calls
# _auto_post_filtered over the helper's seen set — see the POSTPASS
# block in run_scraper. Postpass rows never set the cadence clock
# and are exempt from it, like test rows.
TEST_SYNC_LIMIT = 15

def build_page_url(base_url: str, modifier_pattern: str, page_num: int) -> str:
    if page_num == 1:
        return base_url
    mod = modifier_pattern.replace("{page}", str(page_num))
    if mod.startswith("?") and "?" in base_url:
        mod = "&" + mod[1:]
    if base_url.endswith("/") and mod.startswith("/"):
        return f"{base_url[:-1]}{mod}"
    return f"{base_url}{mod}"

async def extract_cards_from_page(page, default_condition: str = "Used", active_uid: str = "") -> List[dict]:
    # INFINITE-SCROLL HARVEST (2026-10-23): scroll stepwise to the bottom,
    # click any Load More / Show More button, then keep going while the
    # page keeps growing (height or card count still changing). Stop after
    # 2 stable rounds or at MAX_SCROLL_ROUNDS. Paginated sites stabilize
    # immediately, so their behavior is unchanged apart from ~2 extra
    # confirmation scrolls per page.
    last_sig = None
    stable_rounds = 0
    for _round in range(MAX_SCROLL_ROUNDS):
        scroll_height = await page.evaluate("document.body.scrollHeight")
        step = max(350, int(scroll_height / 10))
        for y in range(0, scroll_height, step):
            await page.evaluate(f"window.scrollTo(0, {y})")
            await asyncio.sleep(0.12)
        await page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
        try:
            await page.evaluate("""() => {
                const btns = Array.from(document.querySelectorAll('button, a'));
                const b = btns.find(el => /load more|show more|view more/i.test(el.innerText || '') && el.offsetParent !== null);
                if (b) { b.click(); return true; }
                return false;
            }""")
        except Exception:
            pass
        await asyncio.sleep(1.2)
        try:
            sig = await page.evaluate("""() => document.body.scrollHeight + ':' + document.querySelectorAll('[data-vin], .vehicle-card, .inventory-item, .vehicle-overview, .vehicle-item, .inventory-list-item, .vehicleListCard, .vehicleCard, .v-card, .inventory-vehicle, .vehicle-list-item, .listing-card').length""")
        except Exception:
            sig = None
        if sig is not None and sig == last_sig:
            stable_rounds += 1
            if stable_rounds >= 2:
                break
        else:
            stable_rounds = 0
            last_sig = sig

    vehicles = await page.evaluate("""([defaultCond, uid]) => {
        const results = [];
        const seenVins = new Set();

        const commonMakes = [
            'Toyota', 'Honda', 'Ford', 'Chevrolet', 'Chevy', 'GMC', 'Jeep', 
            'Subaru', 'Nissan', 'Hyundai', 'Kia', 'BMW', 'Mercedes-Benz', 
            'Audi', 'Lexus', 'Ram', 'Dodge', 'Chrysler', 'Mazda', 'Volkswagen', 
            'VW', 'Cadillac', 'Buick', 'Acura', 'Lincoln', 'Volvo', 'Infiniti', 
            'Porsche', 'Mitsubishi', 'Land Rover', 'Tesla', 'Genesis', 
            'Jaguar', 'Alfa Romeo', 'Mini', 'Rivian', 'Lucid', 'Maserati', 
            'Bentley', 'Aston Martin'
        ];

        function parseFromUrl(url) {
            if (!url) return null;
            // DealerOn writes word separators two ways: hyphens in most
            // slugs, '+' in others (CR+V, Grand+Cherokee, Santa+Fe,
            // F+150) — and the CITY segment can itself contain a '+'
            // ("St+Albans"), so the tail after the make is tokenized
            // on BOTH separators instead of normalizing the whole URL
            // (normalizing broke the hyphen-free city match). Without
            // this, those models truncated to their first fragment in
            // the database ("Cr", "Grand", "Super", "F", "Santa").
            // Matches formats like:
            // /used-Huntington-2020-Lincoln-NAUTILUS-SUV-2LMPJ8K94LBL05090
            const m = url.match(/(?:used|new|cpo|certified)-[^-]+-(\\d{4})-([A-Za-z0-9]+)-(.+?)(?:\\?.*)?$/i);
            if (!m) return null;
            const titleWord = w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
            let makeOut = titleWord(m[2]);
            if (m[2].toUpperCase() === 'GMC') makeOut = 'GMC';
            const tokens = m[3].split(/[-+]/).filter(Boolean);
            if (!tokens.length) return null;
            // Two-word makes the single-token make capture can never
            // see whole: the capture stops at the first hyphen, so a
            // Land Rover slug yields make "Land" and reads "Rover" as
            // the model. Mirror of the TWO_WORD model handling below:
            // when the make token plus the first tail token form a
            // known two-word make, consume that token into the make.
            const TWO_WORD_MAKES = {
                'LAND ROVER': 'Land Rover', 'ALFA ROMEO': 'Alfa Romeo',
                'ASTON MARTIN': 'Aston Martin'
            };
            if (tokens.length > 1) {
                const makePair = m[2].toUpperCase() + ' ' + tokens[0].toUpperCase();
                if (TWO_WORD_MAKES[makePair]) {
                    makeOut = TWO_WORD_MAKES[makePair];
                    tokens.shift();
                }
            }
            let modelOut = titleWord(tokens[0]);
            let rest = tokens.slice(1);
            const mu = tokens[0].toUpperCase();
            // Hyphenated models are split by the tokenizer: the model
            // token stops at the hyphen and the rest lands in trim.
            // Re-join the known ones: HR-V, CR-V, CX-5/50/90, F-150/250/350
            if ((mu === 'HR' || mu === 'CR') && rest.length && /^V$/i.test(rest[0])) {
                modelOut = mu + '-V';
                rest = rest.slice(1);
            } else if ((mu === 'CX' || mu === 'F') && rest.length && /^\d+(SD)?$/i.test(rest[0])) {
                // Ford writes the Super Duty token two ways: "F-250"
                // (pure digits) and "F+250SD" (digits + SD suffix,
                // University Ford's slugs). Both mean model F-250 —
                // without the SD allowance the model truncates to "F".
                modelOut = mu + '-' + rest[0].replace(/SD$/i, '');
                rest = rest.slice(1);
            }
            // Two-word models the first-token rule can never see whole.
            const TWO_WORD = {
                'GRAND CHEROKEE': 'Grand Cherokee', 'GRAND WAGONEER': 'Grand Wagoneer',
                'GRAND HIGHLANDER': 'Grand Highlander', 'GRAND CARAVAN': 'Grand Caravan',
                'SANTA FE': 'Santa Fe', 'SANTA CRUZ': 'Santa Cruz',
                'LAND CRUISER': 'Land Cruiser', 'SUPER DUTY': 'Super Duty',
                'TRANSIT CONNECT': 'Transit Connect'
            };
            if (rest.length) {
                const pair = mu + ' ' + rest[0].toUpperCase();
                if (TWO_WORD[pair]) { modelOut = TWO_WORD[pair]; rest = rest.slice(1); }
            }
            // Super Duty trucks carry their F-code inside the model name.
            if (modelOut === 'Super Duty' && rest.length >= 2 && /^F$/i.test(rest[0]) && /^\d+$/.test(rest[1])) {
                modelOut = 'Super Duty F-' + rest[1];
                rest = rest.slice(2);
            }
            // Badge casing the title-caser mangles (Rav4 -> RAV4 etc.).
            const MODEL_CASE = {
                'RAV4': 'RAV4', '4RUNNER': '4Runner', 'RX': 'RX', 'TX': 'TX',
                'NX': 'NX', 'GX': 'GX', 'LX': 'LX', 'UX': 'UX', 'ES': 'ES',
                'IS': 'IS', 'LS': 'LS', 'RC': 'RC', 'MDX': 'MDX', 'RDX': 'RDX',
                'ZDX': 'ZDX', 'ADX': 'ADX', 'TLX': 'TLX', 'ILX': 'ILX',
                'CT4': 'CT4', 'CT5': 'CT5', 'XT4': 'XT4', 'XT5': 'XT5', 'XT6': 'XT6',
                'XC40': 'XC40', 'XC60': 'XC60', 'XC90': 'XC90',
                'GV60': 'GV60', 'GV70': 'GV70', 'GV80': 'GV80',
                'GR86': 'GR86', 'MKZ': 'MKZ', 'NV': 'NV', 'BZ4X': 'bZ4X',
                'IX': 'iX', 'I7': 'i7', 'XM': 'XM'
            };
            if (MODEL_CASE[modelOut.toUpperCase()]) modelOut = MODEL_CASE[modelOut.toUpperCase()];
            return {
                year: parseInt(m[1]),
                make: makeOut,
                model: modelOut,
                trim: rest.join('-').replace(/SUV|Sedan|Truck|Coupe/gi, '').trim()
            };
        }

        // FINAL-PRICE HELPER (price rule, 2026-10-22): the stored price is the
        // dealer's ADVERTISED FINAL price (DealerOn's featured price, e.g.
        // "Moses Price" = retail - savings + doc fee), never the retail line.
        // Key off the featured-price element + stack position, not label text:
        // 1) .vehiclePricingHighlightAmount (the big featured headline figure)
        // 2) the LAST .priceBlockItemPrice row in the stack (the final total
        //    sits last; retail/doc/savings are the rows above it)
        // Returns null when neither is present so callers fall back.
        function finalPriceFromStack(scope) {
            const money = (s) => {
                if (!s) return null;
                const m = String(s).replace(/&#x2B;/g, '+').match(/\$\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,6})/);
                if (!m) return null;
                const v = parseInt(m[1].replace(/,/g, ''));
                return (v >= 1000 && v <= 350000) ? v : null;
            };
            try {
                // New-car cards/pages render TWO highlight amounts: the
                // SAVINGS figure first, the price second (2026-10-23 fix).
                // Take the LARGEST highlight in scope, never the first.
                const feats = scope.querySelectorAll('.vehiclePricingHighlightAmount, [class*="vehiclePricingHighlightAmount"]');
                let bestFeat = null;
                feats.forEach(el => {
                    const v = money(el.innerText || el.textContent);
                    if (v && (!bestFeat || v > bestFeat)) bestFeat = v;
                });
                if (bestFeat) return bestFeat;
                const feat = null;
                const featLi = scope.querySelector('.priceBlockItemFeaturedPrice, [class*="FeaturedPrice"]');
                if (featLi && !feat) {
                    const v = money(featLi.innerText || featLi.textContent);
                    if (v) return v;
                }
                const rows = scope.querySelectorAll('.vehiclePricingStack .priceBlockItemPrice, .priceBlock .priceBlockItemPrice, [class*="priceBlockItemPrice"]');
                if (rows && rows.length > 0) {
                    for (let i = rows.length - 1; i >= 0; i--) {
                        const row = rows[i];
                        // Skip adjustment rows (doc fee / savings / discount) —
                        // the final total is the last NON-adjustment row.
                        const lbl = row.querySelector('[class*="priceBlocItemPriceLabel"], [class*="PriceLabel"]');
                        const lblTxt = lbl ? (lbl.innerText || '') : '';
                        if (/doc fee|savings|discount|rebate/i.test(lblTxt)) continue;
                        const valEl = row.querySelector('[class*="priceBlocItemPriceValue"], [class*="PriceValue"], .do-price-emphasis');
                        const v = money(valEl ? (valEl.innerText || valEl.textContent) : (row.innerText || row.textContent));
                        if (v) return v;
                    }
                }
            } catch (e) {}
            return null;
        }

        // STRATEGY 1: JSON-LD / SCHEMA.ORG
        try {
            const jsonScripts = document.querySelectorAll('script[type="application/ld+json"]');
            jsonScripts.forEach(script => {
                try {
                    let data = JSON.parse(script.innerText);
                    if (!data) return;
                    let items = [];
                    if (Array.isArray(data)) items = data;
                    else if (data['@graph'] && Array.isArray(data['@graph'])) items = data['@graph'];
                    else items = [data];

                    items.forEach(item => {
                        const type = (item['@type'] || '').toLowerCase();
                        if (type.includes('car') || type.includes('vehicle') || type.includes('product') || item.vehicleIdentificationNumber || item.vin) {
                            const vin = item.vehicleIdentificationNumber || item.vin;
                            if (vin && /^[A-HJ-NPR-Z0-9]{17}$/i.test(vin) && !seenVins.has(vin.toUpperCase())) {
                                seenVins.add(vin.toUpperCase());

                                let price = null;
                                if (item.offers) {
                                    const offer = Array.isArray(item.offers) ? item.offers[0] : item.offers;
                                    if (offer) {
                                        // Dealer platforms bury the price in different spots:
                                        // offers.price, offers.priceSpecification(.price), AggregateOffer.lowPrice
                                        let rawPrice = offer.price;
                                        if (rawPrice == null && offer.priceSpecification) {
                                            const spec = Array.isArray(offer.priceSpecification) ? offer.priceSpecification[0] : offer.priceSpecification;
                                            if (spec) rawPrice = spec.price;
                                        }
                                        if (rawPrice == null && offer.lowPrice != null) rawPrice = offer.lowPrice;
                                        if (rawPrice != null) {
                                            const p = parseInt(String(rawPrice).replace(/[^0-9]/g, ''));
                                            if (p >= 1000 && p <= 350000) price = p;
                                        }
                                    }
                                }

                                let image = null;
                                if (item.image) {
                                    if (typeof item.image === 'string') image = item.image;
                                    else if (Array.isArray(item.image) && item.image[0]) {
                                        image = typeof item.image[0] === 'string' ? item.image[0] : (item.image[0].url || item.image[0].contentUrl);
                                    } else if (item.image.url) {
                                        image = item.image.url;
                                    }
                                }

                                let url = item.url || (item.offers && item.offers.url ? item.offers.url : null);
                                if (url && url.startsWith('/')) url = window.location.origin + url;

                                let year = item.modelDate ? parseInt(item.modelDate) : null;
                                if (!year && item.name) {
                                    const yM = item.name.match(/\\b(20[0-2][0-9]|199[0-9])\\b/);
                                    if (yM) year = parseInt(yM[1]);
                                }

                                let make = (typeof item.brand === 'object' ? (item.brand.name || '') : (item.brand || item.manufacturer || '')).trim();
                                let model = (item.model || '').trim();
                                let trim = '';

                                // Overwrite if URL contains exact vehicle specs
                                const urlParsed = parseFromUrl(url);
                                if (urlParsed) {
                                    year = urlParsed.year || year;
                                    make = urlParsed.make || make;
                                    model = urlParsed.model || model;
                                    trim = urlParsed.trim || '';
                                }

                                if (model.toUpperCase() === 'VIN' || !model) model = 'Vehicle';
                                if (!make || make.toUpperCase() === 'OTHER') make = 'Other';

                                const mileage = item.mileageFromOdometer ? parseInt(String(item.mileageFromOdometer.value || item.mileageFromOdometer).replace(/[^0-9]/g, '')) : null;

                                let stockNum = (item.sku || item.identifier || item.mpn || '').toString().trim();
                                if (!stockNum || stockNum.toLowerCase() === 'n/a') {
                                    stockNum = vin.toUpperCase().slice(-8);
                                }

                                results.push({
                                    vin: vin.toUpperCase(),
                                    stock_number: stockNum,
                                    user_id: uid,
                                    year: year || 2026,
                                    make: make,
                                    model: model,
                                    trim: trim,
                                    price: price,
                                    mileage: mileage,
                                    location_name: "Dealership Lot",
                                    image_url: image,
                                    photos: image ? [image] : [],
                                    interior_color: null,
                                    detail_url: url,
                                    color: (item.color || 'Standard'),
                                    body_type: (item.bodyType || 'Other'),
                                    transmission: "Automatic",
                                    status: "Available",
                                    condition: defaultCond,
                                    is_active: true
                                });
                            }
                        }
                    });
                } catch(e) {}
            });
        } catch(e) {}

        if (results.length > 0) {
            // PRICE FILL PASS: JSON-LD often has VIN/stock/miles but no usable price
            // (Moses/DealerOn hides it in the visible card). For any result still
            // missing a price, find its card in the DOM by VIN and read the price there.
            const missingPrice = results.filter(r => !r.price);
            if (missingPrice.length > 0) {
                const fillSelectors = [
                    '[class*="mosesPrice"]', '[class*="moses-price"]',
                    '[class*="finalPrice"]', '[class*="final-price"]',
                    '[class*="internetPrice"]', '[class*="internet-price"]',
                    '[class*="salePrice"]', '[class*="sale-price"]',
                    '.final-price .price-value', '.internet-price .price-value', '.selling-price',
                    '.normal-price .price', '.di-price', '.price-details .price',
                    '[data-price]', '[itemprop="price"]', '.primary-price', '.price-value', '.value'
                ];
                const fillCards = document.querySelectorAll('.vehicle-card, .inventory-item, .vehicle-overview, .vehicle-item, .inventory-list-item, .vehicleListCard, .vehicleCard, .v-card, .inventory-vehicle, .vehicle-list-item, [data-vin], .listing-card, div[class*="inventory-card"], div[class*="vehicle-card"]');
                const priceByVin = {};
                fillCards.forEach(card => {
                    const txt = card.innerText || "";
                    const vm = txt.match(/\\b([A-HJ-NPR-Z0-9]{17})\\b/i) || (card.getAttribute('data-vin') || "").match(/([A-HJ-NPR-Z0-9]{17})/i);
                    if (!vm) return;
                    const vinKey = vm[1].toUpperCase();
                    if (priceByVin[vinKey]) return;
                    // Advertised FINAL price first (featured element / last
                    // stack row) — the generic selectors below see the retail
                    // row first and must not win over it.
                    let p = finalPriceFromStack(card);
                    if (!p) for (const sel of fillSelectors) {
                        const el = card.querySelector(sel);
                        if (el) {
                            const dataP = el.getAttribute('data-price') || el.getAttribute('content');
                            if (dataP && parseInt(dataP) >= 1000) { p = parseInt(dataP); break; }
                            if (el.innerText) {
                                const num = parseInt(el.innerText.replace(/[^0-9]/g, ''));
                                if (num >= 1000 && num <= 350000) { p = num; break; }
                            }
                        }
                    }
                    if (!p) {
                        const lines = txt.split('\\n').map(l => l.trim()).filter(Boolean);
                        for (const line of lines) {
                            if (/per mo|\\/mo|down|discount|savings|rebate|doc fee|estimate/i.test(line)) continue;
                            if (/price|final|sale|internet|selling|our price|market price/i.test(line)) {
                                const m = line.match(/\\$\\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,6})/);
                                if (m) {
                                    const val = parseInt(m[1].replace(/,/g, ''));
                                    if (val >= 1000 && val <= 350000) { p = val; break; }
                                }
                            }
                        }
                    }
                    if (p) priceByVin[vinKey] = p;
                });
                missingPrice.forEach(r => { if (priceByVin[r.vin]) r.price = priceByVin[r.vin]; });
            }
            return results;
        }

        // STRATEGY 2: UNIVERSAL DOM MATRIX
        const cardSelectors = [
            '.vehicle-card', '.inventory-item', '.vehicle-overview', '.vehicle-item',
            '.inventory-list-item', '.vehicleListCard', '.vehicleCard', '.v-card',
            '.inventory-vehicle', '.vehicle-list-item', '[data-vin]', '.listing-card',
            'div[class*="inventory-card"]', 'div[class*="vehicle-card"]'
        ];

        const cards = document.querySelectorAll(cardSelectors.join(', '));
        cards.forEach(card => {
            const cardText = card.innerText || "";
            let vin = card.getAttribute('data-vin') || 
                      card.getAttribute('data-vehicle-vin') || 
                      (card.querySelector('[data-vin]') ? card.querySelector('[data-vin]').getAttribute('data-vin') : null);

            if (!vin) {
                const vinMatch = cardText.match(/\\b([A-HJ-NPR-Z0-9]{17})\\b/i);
                if (vinMatch) vin = vinMatch[1];
            }
            if (!vin || vin.length !== 17 || seenVins.has(vin.toUpperCase())) return;
            seenVins.add(vin.toUpperCase());

            // 1. DETAIL URL
            let detailUrl = null;
            const allLinks = Array.from(card.querySelectorAll('a[href]'));
            for (const a of allLinks) {
                const href = a.getAttribute('href') || '';
                if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
                if (/trade|kbb|value|finance|credit|contact|schedule|service|parts|direction|map|calc|review/i.test(href)) continue;

                if (href.toUpperCase().includes(vin.toUpperCase()) || 
                    /\\/(used|new|certified|vehicle-details|inventory|vehicles|vdp)\\//i.test(href) || 
                    href.endsWith('.html') || href.endsWith('.htm')) {
                    try {
                        detailUrl = new URL(href, window.location.origin).href;
                        break;
                    } catch(e) {}
                }
            }
            if (!detailUrl) {
                const hLink = card.querySelector('h2 a, h3 a, h4 a, .vehicle-title a, .title a, a[class*="headline"]');
                if (hLink && hLink.getAttribute('href')) {
                    try {
                        detailUrl = new URL(hLink.getAttribute('href'), window.location.origin).href;
                    } catch(e) {}
                }
            }

            // 2. STOCK NUMBER EXTRACTION
            let stockNum = card.getAttribute('data-stocknumber') || 
                           card.getAttribute('data-stock') || 
                           card.getAttribute('data-stock-number');

            if (!stockNum) {
                const stockEl = card.querySelector('[class*="stock-number"], [class*="stockNumber"], [class*="stock_number"], .stock, .stock-num, [data-name="stockNumber"]');
                if (stockEl) {
                    const text = stockEl.innerText.replace(/Stock\\s*(?:#|Number|No|:)?\\s*/i, '').trim();
                    if (text && text.length >= 3 && !text.toUpperCase().includes('N/A')) {
                        stockNum = text;
                    }
                }
            }

            if (!stockNum) {
                const stockMatch = cardText.match(/Stock\\s*(?:#|Number|No|:)?\\s*([A-Za-z0-9_-]{3,15})/i);
                if (stockMatch && stockMatch[1] && !stockMatch[1].toUpperCase().includes('VIN')) {
                    stockNum = stockMatch[1].trim();
                }
            }

            if (!stockNum) {
                stockNum = vin.toUpperCase().slice(-8);
            }

            // 3. VEHICLE PHOTO
            let photoUrl = null;
            const imgs = Array.from(card.querySelectorAll('img, source[srcset], [data-src], [data-original], [data-lazy-src], [data-lazy], [data-image], .photo-thumb img, picture img'));
            for (const el of imgs) {
                let candidate = el.getAttribute('data-src') || 
                                el.getAttribute('data-original') || 
                                el.getAttribute('data-lazy-src') || 
                                el.getAttribute('data-lazy') || 
                                el.getAttribute('data-image') || 
                                (el.tagName === 'SOURCE' ? el.getAttribute('srcset') : null) ||
                                el.currentSrc || 
                                el.getAttribute('src');

                if (candidate) {
                    if (candidate.includes(',')) candidate = candidate.split(',')[0].trim().split(' ')[0];
                    if (candidate.startsWith('//')) candidate = window.location.protocol + candidate;
                    else if (candidate.startsWith('/')) candidate = window.location.origin + candidate;

                    const lower = candidate.toLowerCase();
                    const isGarbage = lower.includes('/static/') || lower.includes('placeholder') || 
                                      lower.includes('logo') || lower.includes('banner') || 
                                      lower.includes('1x1') || lower.includes('pixel') || 
                                      lower.includes('icon') || lower.endsWith('.svg') || 
                                      lower.includes('coming-soon') || lower.includes('stock-image') ||
                                      lower.includes('photo-coming');

                    if (candidate.startsWith('http') && !isGarbage) {
                        photoUrl = candidate;
                        break;
                    }
                }
            }

            // 4. PRICE EXTRACTION — advertised FINAL price (featured element /
            // last stack row) wins; generic selectors are only a fallback.
            let price = finalPriceFromStack(card);
            const priceSelectors = [
                // DealerOn (Moses) price stack: big emphasized number inside the price block
                '.vehiclePricingStack .do-price-emphasis', '.priceBlockItemPrice .do-price-emphasis',
                '.do-price-emphasis', '[class*="priceBlockItemPrice"]',
                '[class*="mosesPrice"]', '[class*="moses-price"]',
                '[class*="finalPrice"]', '[class*="final-price"]',
                '[class*="internetPrice"]', '[class*="internet-price"]',
                '[class*="salePrice"]', '[class*="sale-price"]',
                '.final-price .price-value', '.internet-price .price-value', '.selling-price',
                '.normal-price .price', '.di-price', '.price-details .price',
                '[data-price]', '[itemprop="price"]', '.primary-price', '.price-value', '.value'
            ];

            if (!price) for (const sel of priceSelectors) {
                const el = card.querySelector(sel);
                if (el) {
                    const dataP = el.getAttribute('data-price') || el.getAttribute('content');
                    if (dataP && parseInt(dataP) >= 4000) {
                        price = parseInt(dataP);
                        break;
                    }
                    if (el.innerText) {
                        const num = parseInt(el.innerText.replace(/[^0-9]/g, ''));
                        if (num >= 4000 && num <= 350000) {
                            price = num;
                            break;
                        }
                    }
                }
            }

            if (!price) {
                // Text fallback, 3 passes. Dealer cards print price in stacks like
                // "$11,222" on its own line with "Moses Price" on the NEXT line —
                // a same-line label+amount search can never see those.
                const lines = cardText.split('\\n').map(l => l.trim()).filter(Boolean);
                const moneyIn = (s) => {
                    const m = s.match(/\\$\\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,6})/);
                    if (!m) return null;
                    const v = parseInt(m[1].replace(/,/g, ''));
                    return (v >= 1000 && v <= 350000) ? v : null;
                };
                const skipLine = (s) => /per mo|\\/mo|down payment|discount|savings|rebate|doc fee|estimate|payment/i.test(s);
                // Pass 1: label and amount on the same line. Retail/MSRP lines
                // are skipped here so the stack's final-price line wins; a
                // retail-only card is still caught by passes 2 and 3.
                for (const line of lines) {
                    if (skipLine(line)) continue;
                    if (/retail|msrp|list price/i.test(line)) continue;
                    if (/price|final|sale|internet|selling|our price|market price/i.test(line)) {
                        const v = moneyIn(line);
                        if (v) { price = v; break; }
                    }
                }
                // Pass 2: label line, amount on one of the next 2 lines
                if (!price) {
                    for (let i = 0; i < lines.length && !price; i++) {
                        if (skipLine(lines[i])) continue;
                        if (/price|final|sale|internet|selling|market/i.test(lines[i]) && !moneyIn(lines[i])) {
                            for (let j = i + 1; j <= Math.min(i + 2, lines.length - 1); j++) {
                                if (skipLine(lines[j])) continue;
                                const v = moneyIn(lines[j]);
                                if (v) { price = v; break; }
                            }
                        }
                    }
                }
                // Pass 3: first standalone money line in the card (the big headline price)
                if (!price) {
                    for (const line of lines) {
                        if (skipLine(line)) continue;
                        if (/^\\$\\s*[0-9]{1,3}(?:,[0-9]{3})+$/.test(line) || /^\\$\\s*[0-9]{4,6}$/.test(line)) {
                            const v = moneyIn(line);
                            if (v) { price = v; break; }
                        }
                    }
                }
            }

            // 5. LOCATION
            let exactLocation = "";
            const locEl = card.querySelector('[class*="location"], [class*="dealership"], [class*="store-name"], i[class*="marker"] ~ span');
            if (locEl && locEl.innerText.trim().length > 3) exactLocation = locEl.innerText.trim();
            if (!exactLocation) {
                const lines = cardText.split('\\n').map(l => l.trim()).filter(Boolean);
                for (const line of lines) {
                    if (/^(Moses|Hendrick|Sonic|CarMax|AutoNation|Ken Garff|Penske|Bill|Bob|Joe|Jim)/i.test(line) && !/Price|Stock|VIN|Save|Doc|Value|Trade/i.test(line)) {
                        exactLocation = line;
                        break;
                    }
                }
            }
            if (!exactLocation) exactLocation = "Dealership Lot";

            // 6. YEAR, MAKE, MODEL, TRIM EXTRACTION
            const urlData = parseFromUrl(detailUrl);
            let year = urlData ? urlData.year : null;
            let detectedMake = urlData ? urlData.make : null;
            let detectedModel = urlData ? urlData.model : null;
            let detectedTrim = urlData ? urlData.trim : "";

            if (!year) {
                const yearMatch = cardText.match(/\\b(20[0-2][0-9]|199[0-9])\\b/);
                year = yearMatch ? parseInt(yearMatch[1]) : 2026;
            }

            // Title element search if URL parsing was not possible
            if (!detectedMake || detectedMake === 'Other') {
                const titleHeading = card.querySelector('h2, h3, h4, .vehicle-title, [class*="title"]');
                const titleStr = titleHeading ? titleHeading.innerText.trim() : cardText;

                for (const m of commonMakes) {
                    const regex = new RegExp('\\\\b' + m + '\\\\b\\\\s+([A-Za-z0-9\\\\-\\s]{2,40})', 'i');
                    const mMatch = titleStr.match(regex);
                    if (mMatch) {
                        detectedMake = m;
                        const words = mMatch[1].split('\\n')[0].trim().split(' ').filter(Boolean);
                        detectedModel = words[0] || "Vehicle";
                        // Two-word models (Grand Cherokee, Santa Fe…)
                        const TWO_WORD_TITLES = ['Grand Cherokee', 'Grand Wagoneer', 'Grand Highlander', 'Grand Caravan', 'Santa Fe', 'Santa Cruz', 'Land Cruiser', 'Super Duty', 'Transit Connect'];
                        if (words.length > 1 && TWO_WORD_TITLES.some(t => t.toLowerCase() === (words[0] + ' ' + words[1]).toLowerCase())) {
                            detectedModel = words[0] + ' ' + words[1];
                            words.splice(1, 1);
                        }
                        if (words.length > 1) {
                            detectedTrim = words.slice(1).join(' ').replace(/SE|LE|XLE|Sport|AWD|4WD|FWD/gi, '').trim();
                        }
                        break;
                    }
                }
            }

            // Safety guards against generic defaults
            if (!detectedMake) detectedMake = "Other";
            if (!detectedModel || detectedModel.toUpperCase() === 'VIN') detectedModel = "Vehicle";

            // 7. MILEAGE
            // New-car default (Matthew, 2026-10-23): when the site
            // publishes no mileage for a NEW vehicle, store 1,000 —
            // Facebook's form refuses anything under 300, and the
            // old placeholder (5) got brand-new listings blocked.
            // The extension discloses in the listing description
            // that a defaulted figure means actual miles may be
            // less. Real published mileage always wins.
            const mileMatch = cardText.match(/([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,6})\\s*(?:miles|mi\\b)/i);
            const mileage = mileMatch ? parseInt(mileMatch[1].replace(/,/g, '')) : (defaultCond === "New" ? 1000 : null);

            // 8. COLOR
            let color = "Standard";
            const colorRegex = /\\b(Black|White|Silver|Gray|Grey|Red|Blue|Navy|Brown|Green|Gold|Beige|Tan|Burgundy|Orange|Yellow|Charcoal)\\b/i;
            const extMatch = cardText.match(colorRegex);
            if (extMatch) {
                color = extMatch[1].charAt(0).toUpperCase() + extMatch[1].slice(1).toLowerCase();
                if (color === "Grey") color = "Gray";
            }

            // 9. BODY TYPE
            let bodyType = "Other";
            if (/SUV|Crossover|Sport Utility/i.test(cardText)) bodyType = "SUV";
            else if (/Truck|Crew Cab|Pickup/i.test(cardText)) bodyType = "Truck";
            else if (/Sedan/i.test(cardText)) bodyType = "Sedan";
            else if (/Coupe|Mustang/i.test(cardText)) bodyType = "Coupe";
            else if (/Van|Minivan|Odyssey|Sienna|Pacifica/i.test(cardText)) bodyType = "Van";

            results.push({
                vin: vin.toUpperCase(),
                stock_number: stockNum,
                user_id: uid,
                year: year,
                make: detectedMake,
                model: detectedModel,
                trim: detectedTrim,
                price: price,
                price_status: price ? null : (/call\s+for\s+price/i.test(cardText) ? "call" : "none"),
                mileage: mileage,
                location_name: exactLocation,
                image_url: photoUrl,
                photos: photoUrl ? [photoUrl] : [],
                interior_color: null,
                detail_url: detailUrl,
                color: color,
                body_type: bodyType,
                transmission: "Automatic",
                status: "Available",
                condition: defaultCond,
                is_active: true
            });
        });

        return results;
    }""", [default_condition, active_uid])

    return vehicles


# =============================================================================
# ============ SYNC CLEANUP LANE (CANDIDATE 2026-12-31, NOT SHIPPED) ==========
# =============================================================================
# Matt's Dec 31 rulings, applied at the single choke point every feed
# passes through (push_batch_to_supabase), so SRP/DWS/VDP records all
# get the same treatment:
#   * Make/model normalization uses EXPLICIT (make, model) pairs ONLY.
#     No length rule, ever: real short models (Lexus RX/NX/TX/ES/GX/UX/
#     LX/IS, BMW X1/X3/X5) are not in any map and pass through untouched.
#     Pairs whose true model cannot be proven from the record itself
#     are FLAG-ONLY (returned in the flags list, record unchanged).
#   * " W And " -> " With " in color / interior_color (the dealer feed's
#     mangled "w/" two-tone / stitching separator).
#   * Machine tags in brackets ("[Extra_Cost_Color]", "[Soul_Red]")
#     are stripped from color / interior_color.
#   * Interior placeholders ("Sport", "Pro-4X", "G") are blanked to
#     None. Missing interior color is NEVER auto-filled (hard rule).
#   * VIN-as-stock is a FLAG ONLY: stock_number == last 8 of VIN (the
#     fallback three extractors use when a feed shows no stock number).
#     stock_number itself is NEVER rewritten (it is a matching key).
#     The flag is logged per batch; persisting it needs an additive
#     boolean column, which is a separate gated DDL (not in this build).
#   * The 1,000-mile new-car placeholder is NOT touched by this lane.
# Pure functions; the harness in items/sync exercises them directly.

_MAKE_CANONICAL = {"Bmw": "BMW"}

# (make, model) -> canonical model. Every entry is an explicit pair
# verified against live rows + the row's own trim evidence (see
# REPORT-sync.md). BMW numeric singles are the Series cars: every
# sampled live row's trim begins "Series-".
_MODEL_CANONICAL = {
    ("BMW", "2"): "2 Series",
    ("BMW", "3"): "3 Series",
    ("BMW", "4"): "4 Series",
    ("BMW", "5"): "5 Series",
    ("BMW", "6"): "6 Series",
    ("BMW", "7"): "7 Series",
    ("BMW", "8"): "8 Series",
    ("BMW", "Ix3"): "iX3",
    ("BMW", "Ix5"): "iX5",
    ("Toyota", "Bz"): "bZ",
    ("Lexus", "Rz"): "RZ",
    ("Ford", "F-250"): "Super Duty F-250",
    ("Ford", "F-350"): "Super Duty F-350",
    ("Ford", "F-350SD"): "Super Duty F-350",
}

# (make, model) -> model provable only when the record's trim carries
# the named token; otherwise flag-only.
_MODEL_TRIM_EVIDENCE = {
    ("Toyota", "Gr"): ("Corolla", "GR Corolla"),
    ("Toyota", "C"): ("HR-", "C-HR"),
    ("Toyota", "Toyota"): ("Crown-Signia", "Crown Signia"),
}

# Explicit pairs known junky but NOT provable from the record: flag
# only, never rewritten.
_MODEL_FLAG_ONLY = {
    ("Toyota", "Grmn"),
    ("Mercedes-Benz", "AMG"),
    ("Other", "Vehicle"),
}

_INTERIOR_PLACEHOLDERS = {"Sport", "Pro-4X", "G"}
_BRACKET_TAG_RE = re.compile(r"\s*\[[A-Za-z0-9_\- ]*_[A-Za-z0-9_\- ]*\]")


def _clean_color_text(value):
    """' W And ' -> ' With '; strip [Machine_Tag] segments. None-safe."""
    if not value or not isinstance(value, str):
        return value
    out = _BRACKET_TAG_RE.sub("", value)
    out = re.sub(r"\s+W\s+And\s+", " With ", out)
    return re.sub(r"\s{2,}", " ", out).strip() or None


def stock_number_is_vin(stock_number, vin):
    """True when stock_number is the VIN-derived fallback: the full
    VIN or its last 8 characters (the extractors' no-stock fallback)."""
    if not stock_number or not vin:
        return False
    s = str(stock_number).strip().upper()
    v = str(vin).strip().upper()
    return s == v or (len(v) == 17 and s == v[-8:])


def normalize_sync_record(rec):
    """Apply the sync cleanup lane to one record in place.
    Returns a list of flag strings (flag-only findings, VIN-as-stock).
    Never touches mileage, price, photos, or stock_number."""
    flags = []
    if not isinstance(rec, dict):
        return flags
    make = rec.get("make")
    if isinstance(make, str) and make in _MAKE_CANONICAL:
        rec["make"] = _MAKE_CANONICAL[make]
        make = rec["make"]
    model = rec.get("model")
    if isinstance(model, str) and model:
        trim = rec.get("trim") or ""
        if make == "Harley" and model == "Davidson":
            rec["make"] = "Harley-Davidson"
            rec["model"] = ""  # model column is NOT NULL; '' = no model token proven
            flags.append("harley_split_merged")
        elif (make, model) in _MODEL_CANONICAL:
            rec["model"] = _MODEL_CANONICAL[(make, model)]
        elif (make, model) in _MODEL_TRIM_EVIDENCE:
            token, target = _MODEL_TRIM_EVIDENCE[(make, model)]
            if token in trim:
                rec["model"] = target
            else:
                flags.append(f"model_unproven:{make}/{model}")
        elif (make, model) in _MODEL_FLAG_ONLY:
            flags.append(f"model_unproven:{make}/{model}")
        # ("Toyota","Toyota") with a Crown trim that is not Signia:
        if (make, model) == ("Toyota", "Toyota") and "Crown-" in trim and "Crown-Signia" not in trim:
            rec["model"] = "Crown"
            flags = [f for f in flags if f != "model_unproven:Toyota/Toyota"]
    for key in ("color", "interior_color"):
        if key in rec:
            rec[key] = _clean_color_text(rec.get(key))
    ic = rec.get("interior_color")
    if isinstance(ic, str) and ic.strip() in _INTERIOR_PLACEHOLDERS:
        rec["interior_color"] = None
        flags.append("interior_placeholder_blanked")
    if stock_number_is_vin(rec.get("stock_number"), rec.get("vin")):
        flags.append("stock_is_vin")
    return flags


def _record_matches_stored(rec, stored):
    """True only when every key the record carries already equals the
    stored row (diff-before-write). Any doubt (missing stored row,
    type mismatch that does not coerce cleanly) returns False, so the
    record is written exactly as before this lane existed."""
    if stored is None:
        return False
    for k, v in rec.items():
        if k.startswith("_"):
            continue
        sv = stored.get(k)
        if v == sv:
            continue
        # PostgREST returns numbers as int/float and jsonb as Python
        # objects; a str() pass covers int-vs-float spelling only.
        if isinstance(v, (int, float)) and isinstance(sv, (int, float)) and v == sv:
            continue
        return False
    return True

# ========================== SYNC CLEANUP LANE END ============================

def push_batch_to_supabase(records: List[dict]) -> int:
    if not records:
        return 0
    unique_by_vin = {r["vin"]: r for r in records if r.get("vin")}
    # SYNC CLEANUP LANE: normalize every record once, here, before any
    # preservation/diff logic reads it. Flags are counted + logged;
    # flag-only findings never mutate the record.
    _cleanup_flags = {}
    for _r in unique_by_vin.values():
        for _f in normalize_sync_record(_r):
            _cleanup_flags[_f] = _cleanup_flags.get(_f, 0) + 1
    if _cleanup_flags:
        print(f"[*] Sync cleanup: {_cleanup_flags}")

    # Preserve a numeric price already stored when this scrape found none.
    # This protects a price the user typed in manually for a Call for
    # Price / unpriced vehicle. When a later scrape DOES find a numeric
    # dealer price, that new value replaces the stored one automatically.
    try:
        missing_by_user = {}
        for r in unique_by_vin.values():
            if not r.get("price") and r.get("user_id"):
                missing_by_user.setdefault(r["user_id"], []).append(r["vin"])
        for uid, vins in missing_by_user.items():
            existing_prices = {}
            for i in range(0, len(vins), 200):
                chunk = vins[i:i + 200]
                res = (
                    db.table("scraped_inventory")
                    .select("vin, price")
                    .eq("user_id", uid)
                    .in_("vin", chunk)
                    .execute()
                )
                for row in res.data or []:
                    if row.get("price"):
                        existing_prices[row["vin"]] = row["price"]
            for r in unique_by_vin.values():
                if (
                    r.get("user_id") == uid
                    and not r.get("price")
                    and r.get("vin") in existing_prices
                ):
                    r["price"] = existing_prices[r["vin"]]
    except Exception as e:
        print(f"[!] Existing-price preservation warning (non-fatal): {e}")

    # Preserve a real stored gallery against a not-really-collected
    # scrape (photo under-collection repair, 2026-11-05 — see the
    # PHOTO UNDER-COLLECTION REPAIR banner at enrich_cars_with_vdp).
    # When this scrape's photo set for a car holds ZERO real photos
    # (empty, stock-render-only or placeholder-only — the stripped
    # DealerOn variant's signature) but the stored row holds real
    # ones, the stored photos + image_url win, exactly as a stored
    # price wins over a price-less scrape above. An incoming set with
    # any real photo replaces the stored one normally, so a dealer's
    # genuine gallery change is never blocked.
    try:
        thin_by_user = {}
        for r in unique_by_vin.values():
            if r.get("user_id") and _real_photo_count(r) == 0:
                thin_by_user.setdefault(r["user_id"], []).append(r["vin"])
        for uid, vins in thin_by_user.items():
            stored_photos = {}
            for i in range(0, len(vins), 200):
                chunk = vins[i:i + 200]
                res = (
                    db.table("scraped_inventory")
                    .select("vin, photos, image_url")
                    .eq("user_id", uid)
                    .in_("vin", chunk)
                    .execute()
                )
                for row in res.data or []:
                    if _real_photo_count(row) > 0:
                        stored_photos[row["vin"]] = row
            for r in unique_by_vin.values():
                if r.get("user_id") == uid and r.get("vin") in stored_photos:
                    r["photos"] = stored_photos[r["vin"]].get("photos") or []
                    if stored_photos[r["vin"]].get("image_url"):
                        r["image_url"] = stored_photos[r["vin"]]["image_url"]
    except Exception as e:
        print(f"[!] Stored-gallery preservation warning (non-fatal): {e}")

    # Preserve user-added photos with the same precedence as a manually
    # typed price (the block above). Photos a user shoots for a car the
    # dealer site shows without any live in scraped_inventory
    # .custom_photo_urls; scrape records never carry that column, so
    # the upsert below leaves it untouched and the user's set survives
    # every sync on its own. The one active step: when THIS scrape
    # found real dealer photos for a car whose stored row still
    # carries user photos, the dealer's gallery takes over — retire
    # the manual set (clear it on the record) so hand-shot photos
    # never trail along behind the dealer's own. "Real" is
    # _real_photo_count's test (Matthew, 2026-11-16): factory stock
    # art (/assets/stock/ renders) and placeholders retire nothing,
    # so a rep's own photos survive until the dealer's site
    # publishes photos of the actual vehicle.
    try:
        retire_by_user = {}
        for r in unique_by_vin.values():
            if r.get("user_id") and _real_photo_count(r) > 0:
                retire_by_user.setdefault(r["user_id"], []).append(r["vin"])
        for uid, vins in retire_by_user.items():
            stored_custom = {}
            for i in range(0, len(vins), 200):
                chunk = vins[i:i + 200]
                res = (
                    db.table("scraped_inventory")
                    .select("vin, custom_photo_urls")
                    .eq("user_id", uid)
                    .in_("vin", chunk)
                    .execute()
                )
                for row in res.data or []:
                    if row.get("custom_photo_urls"):
                        stored_custom[row["vin"]] = row["custom_photo_urls"]
            for r in unique_by_vin.values():
                if r.get("user_id") == uid and r.get("vin") in stored_custom:
                    r["custom_photo_urls"] = []
    except Exception as e:
        print(f"[!] Custom-photo retirement warning (non-fatal): {e}")

    # DIFF-BEFORE-WRITE (candidate, see REPORT-sync.md): the stored
    # rows for this batch are already the ground truth the tally
    # compares against; a record identical to its stored row on every
    # key it carries is skipped instead of upserted. Fail-open: any
    # read failure writes the whole batch exactly as before. Return
    # value keeps the tally contract: upserted + verified-unchanged
    # == records confirmed present, so _prod_tally_register_push sees
    # the same "every unique VIN accounted for" signal as before.
    to_write = list(unique_by_vin.values())
    verified_unchanged = 0
    try:
        by_user = {}
        for r in to_write:
            if r.get("user_id"):
                by_user.setdefault(r["user_id"], []).append(r["vin"])
        stored_by_key = {}
        for uid, vins in by_user.items():
            for i in range(0, len(vins), 200):
                chunk = vins[i:i + 200]
                res = (
                    db.table("scraped_inventory")
                    .select("*")
                    .eq("user_id", uid)
                    .in_("vin", chunk)
                    .execute()
                )
                for row in res.data or []:
                    stored_by_key[(uid, row.get("vin"))] = row
        kept = []
        for r in to_write:
            if _record_matches_stored(r, stored_by_key.get((r.get("user_id"), r.get("vin")))):
                verified_unchanged += 1
            else:
                kept.append(r)
        to_write = kept
        if verified_unchanged:
            print(f"[*] Diff-before-write: skipped {verified_unchanged} unchanged record(s)")
    except Exception as e:
        print(f"[!] Diff-before-write warning (non-fatal, writing all): {e}")
        to_write = list(unique_by_vin.values())
        verified_unchanged = 0
    if not to_write:
        return verified_unchanged
    try:
        res = db.table("scraped_inventory").upsert(
            to_write,
            on_conflict="vin, user_id"
        ).execute()
        return (len(res.data) if res.data else 0) + verified_unchanged
    except Exception as e:
        print(f"[!] Batch upsert error: {e}")
        return 0

# ==============================================================================
# ==================== CARFAX REPORT LINK CAPTURE (2026-10-29) =================
# ==============================================================================
# Phase 2 of Matthew's CARFAX ask (the shadow trial in scraper_next
# proved the shape first: 938 of his 982 active Used/CPO cars carry a
# published report — 95.5%). Dealer VDPs carry a "Show Me the CARFAX"
# badge in the car's benefits block whose anchor opens the free CARFAX
# report the dealer publishes for that car (on the Moses/DealerOn
# template: <a class="reportImg" data-loc="carfax"
# href="https://www.carfax.com/vehiclehistory/ar20/<token>">, verified
# in the raw served HTML — no JS execution needed).
#
# * extract_carfax_url() is a pure function over one VDP's raw HTML.
#   Scoping mirrors the price_status rule below: script/style are
#   stripped first (the platform's CSS mentions the cross-sell classes
#   long before the real section), then the page is cut at the
#   "Vehicles You Might Like" cross-sell — a cross-sell car's badge
#   must never land on the host car.
# * Validation: a URL that carries a parseable VIN (a vin= parameter
#   or a path segment that is exactly a VIN) must name THIS car, or
#   the link is refused and filed in scraper_uncertain — a wrong-car
#   report link in a listing is the critical hazard. The DealerOn
#   ar20 token carries no parseable VIN; there the section scoping +
#   the report path shape are the guards.
# * WRITE RULE: car["carfax_url"] is set ONLY on a verified find. A
#   no-find never sets the key, so the upsert in push_batch_to_supabase
#   (which only SETs the keys a record carries) can never erase a
#   previously captured link. Used / Certified cars only — a new car's
#   report is meaningless. Fully fail-open: a CARFAX failure can never
#   fail the car's sync.

_CARFAX_CROSS_SELL_MARKERS = (
    "vehicles you might like",
    "you may also like",
    "similar vehicles",
    "recommended vehicles",
    "similar-vehicles",
)
_CARFAX_ANCHOR_RE = re.compile(r"<a\b[^>]*>.*?</a>", re.S | re.I)
_CARFAX_HREF_RE = re.compile(r"""href\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.I)
_CARFAX_VIN_TOKEN_RE = re.compile(r"^[A-HJ-NPR-Z0-9]{17}$")
_CARFAX_RUN_ID = "prod-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _carfax_main_section(html: str) -> str:
    """The car's own VDP region: script/style stripped, cut at the
    cross-sell — the same scoping the price_status rule uses."""
    stripped = re.sub(r"<script.*?</script>|<style.*?</style>", " ", html, flags=re.S | re.I)
    low = stripped.lower()
    cut = len(stripped)
    for marker in _CARFAX_CROSS_SELL_MARKERS:
        idx = low.find(marker)
        if 0 <= idx < cut:
            cut = idx
    return stripped[:cut]


def _carfax_url_vin(url: str):
    """A VIN the URL itself asserts, or None: the vin= query parameter,
    or a path segment that is exactly a 17-char VIN. An opaque report
    token (DealerOn's ar20) yields None — no assertion to check."""
    try:
        parts = urlparse(url)
    except Exception:
        return None
    for pair in (parts.query or "").split("&"):
        if pair.lower().startswith("vin="):
            val = pair[4:].strip().upper()
            if _CARFAX_VIN_TOKEN_RE.match(val):
                return val
    for seg in (parts.path or "").split("/"):
        seg = seg.strip().upper()
        if _CARFAX_VIN_TOKEN_RE.match(seg):
            return seg
    return None


def extract_carfax_url(html: str, vin: str, page_url: str = "") -> dict:
    """Find this car's CARFAX report link in its VDP HTML.

    Returns {url, form, badge_seen, reject, evidence}:
    * form: "direct" (carfax.com report URL), "redirector" (a URL
      naming carfax off-host), "dealer_page" (dealer-hosted report
      path), "js_only" (badge present, no usable href), or None.
    * reject: a human reason when a badge link was REFUSED (the
      caller files it in scraper_uncertain); url is None then.
    """
    out = {"url": None, "form": None, "badge_seen": False,
           "reject": None, "evidence": ""}
    if not html:
        return out
    main = _carfax_main_section(html)
    origin = ""
    if page_url:
        p = urlparse(page_url)
        if p.scheme and p.netloc:
            origin = f"{p.scheme}://{p.netloc}"

    candidates = []
    for m in _CARFAX_ANCHOR_RE.finditer(main):
        block = m.group(0)
        if "carfax" not in block.lower():
            continue
        out["badge_seen"] = True
        open_tag = block[:block.find(">") + 1] if ">" in block else block
        hm = _CARFAX_HREF_RE.search(open_tag)
        href = ""
        if hm:
            href = (hm.group(1) or hm.group(2) or "").strip()
        if href and not href.lower().startswith(("javascript:", "#", "mailto:")):
            candidates.append(href)
    if not out["badge_seen"]:
        # Badge artwork can exist without any anchor wrapping it.
        if re.search(r"partnerstatic\.carfax\.com|data-loc=[\"']carfax[\"']", main, re.I):
            out["badge_seen"] = True
    if not out["badge_seen"]:
        return out
    if not candidates:
        out["form"] = "js_only"
        out["evidence"] = "CARFAX badge present but no usable anchor href (JS-only)"
        return out

    vin_u = (vin or "").strip().upper()
    first_bad = None
    for raw in candidates:
        href = raw.replace("&amp;", "&")
        if href.startswith("//"):
            href = "https:" + href
        elif href.startswith("/") and origin:
            href = origin + href
        if not href.startswith("http"):
            continue
        host = (urlparse(href).netloc or "").lower()
        path = (urlparse(href).path or "").lower()
        if host.endswith("carfax.com"):
            form = "direct"
            is_report = "/vehiclehistory/" in path
        elif "carfax" in href.lower():
            form, is_report = "redirector", True
        elif any(t in path for t in ("vehiclehistory", "vehicle-history",
                                     "history-report", "carfax")):
            form, is_report = "dealer_page", True
        else:
            form, is_report = None, False
        if not is_report:
            if first_bad is None:
                first_bad = (href, "badge link does not resolve to a report URL")
            continue
        asserted = _carfax_url_vin(href)
        if asserted and vin_u and asserted != vin_u:
            if first_bad is None:
                first_bad = (href, f"report URL names VIN {asserted}, not this car's VIN {vin_u}")
            continue
        out["url"] = href
        out["form"] = form
        out["evidence"] = f"form={form}; href={href[:180]}"
        return out
    if first_bad:
        out["reject"] = first_bad[1]
        out["evidence"] = f"refused href={first_bad[0][:180]}"
    elif candidates:
        out["form"] = "js_only"
        out["evidence"] = "CARFAX anchors present but none carried an http(s) href"
    return out


def _carfax_in_scope(car: dict) -> bool:
    """Used / Certified Pre-Owned only — the trial's scope rule."""
    cond = (car.get("condition") or "").strip().lower()
    return cond.startswith("used") or cond.startswith("certified")


def _log_carfax_reject(car: dict, result: dict):
    """File a refused CARFAX link in scraper_uncertain (the review
    list) with the evidence, fail-open like every other tally here:
    a logging failure is a printed warning, never a sync failure."""
    try:
        detail_url = car.get("detail_url") or ""
        host = urlparse(detail_url).netloc.lower() if detail_url else ""
        db.table("scraper_uncertain").insert({
            "run_id": _CARFAX_RUN_ID,
            "user_id": car.get("user_id"),
            "site_key": (host + "|" + (car.get("condition") or "")) if host else None,
            "vin": car.get("vin"),
            "field": "carfax_url",
            "found_value": (result.get("evidence") or "")[:180],
            "reason": f"CARFAX link rejected: {result.get('reject')}",
            "evidence": (result.get("evidence") or "")[:500],
        }).execute()
    except Exception as e:
        print(f"[!] CARFAX uncertain-log warning (non-fatal): {e}")


# ==============================================================================
# ==================== VDP ENRICHMENT (photos + final price) ===================
# ==============================================================================
# SRP cards only ever expose ONE photo per vehicle and (on DealerOn) a price
# stack whose first row is RETAIL. The detail page (VDP) has both the full
# gallery and the advertised final price, and DealerOn serves them in the raw
# HTML, so a plain request per vehicle (via the browser context, sharing its
# UA/cookies) is enough — no extra page render.

MAX_PHOTOS_PER_VEHICLE = 20
VDP_FETCH_CONCURRENCY = 5


def hi_res_photo_url(url: str, add_width: bool = False) -> str:
    """Mirror of the app's hiResPhotoUrl(): rewrite a numeric width/w query
    param below 1600 up to 1600. Optionally append width=1600 when the photo
    service URL has no width param at all (DealerOn photo URLs accept it)."""
    if not url or not isinstance(url, str):
        return url
    try:
        parts = urlparse(url)
        pairs = parse_qsl(parts.query, keep_blank_values=True)
        out_pairs = []
        seen_width = False
        for k, v in pairs:
            if k.lower() in ("width", "w"):
                seen_width = True
                if v.isdigit() and int(v) < 1600:
                    out_pairs.append((k, "1600"))
                    continue
            out_pairs.append((k, v))
        if add_width and not seen_width:
            out_pairs.append(("width", "1600"))
        # safe=":" keeps the timestamp in the dealer's canonical literal form.
        return urlunparse(parts._replace(query=urlencode(out_pairs, safe=":")))
    except Exception:
        return url


def _money_int(raw) -> int:
    """Parse a price-ish value ('$11,327', '11327.00', 11327) to int or None."""
    if raw is None:
        return None
    try:
        v = int(float(str(raw).replace("$", "").replace(",", "").strip()))
    except (TypeError, ValueError):
        return None
    return v if 1000 <= v <= 350000 else None


def _mileage_int(raw) -> int:
    """Parse an odometer value to int or None. Wider band than prices:
    a new car can legitimately show a few hundred miles (the VDP spec
    block once stored NULL for a 442-mile car because _money_int's
    price floor of 1,000 discarded it), and a high-mile trade can pass
    350k. Range sanity only: 0..2,000,000."""
    if raw is None:
        return None
    try:
        v = int(float(str(raw).replace(",", "").strip()))
    except (TypeError, ValueError):
        return None
    return v if 0 <= v <= 2000000 else None


# ==============================================================================
# ==================== DEALERCENTER DWS PLATFORM (2026-11-05) ==================
# ==============================================================================
# DealerCenter "DWS" dealer sites (WordPress theme dws-v3; media on
# imagescf.dealercenter.net; first account: Clear Choice Auto Sales of
# Ashland, Mike Thompson) render inventory in a structure the two
# generic strategies above cannot see: cards are
# <div class="vehicle-container ..." data-vehicle-id="vehicle-id-<VIN>">
# (no [data-vin], no .vehicle-card class, VIN never printed in card
# text), so both capped proof crawls for that account checked 0 cars
# on a lot whose page header reads "50 Available Vehicles".
#
# The platform's own data path, verified live 2026-11-05:
# * Page 1 of a listing is server-rendered in the feed HTML (13 cards);
#   the load-more container carries data-total-pages / data-perpage.
# * Pages 2..N come from the site's own AJAX: POST
#   <origin>/wp-admin/admin-ajax.php with action=dws_inventory_vehicles
#   and page_no=N (the remaining fields the site's JS sends are empty
#   for an unfiltered listing) -> an HTML fragment of the same cards.
#   Pages 1-4 assembled this way yield exactly the site's 50 VINs.
# * Card fields are fenced per card by construction (each segment is
#   one car's container): VIN + stock suffix (data-sn), title (year
#   make model trim, ALL CAPS), odometer / transmission detail rows,
#   the VDP link (page-1 cards point at /inventory/<make>/<model>/<sn>/;
#   AJAX-fragment cards point at /get-prequalified/<same slugs> — the
#   VDP is the /inventory/ form), one photo (srcset), and the price
#   block. Card price rule: the fee anchor's data-total-price (vehicle
#   price + dealer fees) IS the advertised final price — the same
#   figure the VDP prints as its headline (verified: $19,983 + $499 doc
#   = $20,482). A struck-through "Price:" row is the pre-discount line
#   and never wins; "Sale Price" rows and data-total-price outrank it.
# * VDPs are server-rendered too: spec rows are
#   dws-label__<field> + .vehicle-value pairs (stocknumber, trim,
#   odometer, exteriorcolor, interiorcolor, vin, ...; "-" means the
#   dealer publishes no value), the price field is
#   dws-field-vehicleprice carrying data-total-price (or the
#   dws-call-for-price class), and the photo gallery is the
#   .dws-vehicles-slider-item-container slider (data-lazy 1024w
#   images) — fenced to the car's own gallery, so cross-sell thumbs
#   elsewhere on the page can never leak in.
# * The site serves ONE shared default image as the entire gallery of
#   cars that have no photos (the same imagescf file was the sole
#   photo of two unrelated cars). _strip_shared_placeholder_photos
#   removes a file that is the SOLE photo of 2+ cars in one batch:
#   an identical file on two VINs is not either car's real photo, and
#   a photo-less car must stay photo-less (no-photo rule).
#
# Everything here is ADDITIVE: crawl_dws_feed returns None unless the
# fetched feed page carries the platform fingerprint, and the
# parse_vdp_details branch triggers only on DWS-only class names, so
# every existing site's behavior is byte-identical.

_DWS_VIN_RE = re.compile(r"^[A-HJ-NPR-Z0-9]{17}$", re.I)


def _dws_is_platform(html: str) -> bool:
    """Fingerprint of a DealerCenter DWS listing page."""
    if not html:
        return False
    return (
        'data-vehicle-id="vehicle-id-' in html
        and "dealercenter" in html.lower()
    )


def _dws_card_price(segment: str):
    """(price, price_status) from ONE card's own price block.

    The fee anchor's data-total-price (vehicle price + dealer fees) is
    the advertised final figure; a "Sale Price" row outranks the
    struck-through "Price:" row, which never wins while any other row
    exists. No figure at all -> the dealer's own state: 'call' when the
    card says Call for Price, else 'none'."""
    if "dws-call-for-price" in segment or re.search(
        r"call\s+for\s+price", segment, re.I
    ):
        return None, "call"
    pi = segment.find("vehicle-price-container")
    zone = segment[pi:pi + 5000] if pi >= 0 else segment
    m = re.search(r'data-total-price="(\d+)"', zone)
    if m:
        v = _money_int(m.group(1))
        if v:
            return v, None
    rows = []
    for rm in re.finditer(
        r'<div class="vehicle-price-col([^"]*)"[^>]*>\s*'
        r'<span class="vehicle-price-label">([^<]+)</span>\s*'
        r'<span class="vehicle-price-value[^"]*">\s*\$?\s*'
        r"([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,6})",
        zone,
        re.S,
    ):
        v = _money_int(rm.group(3))
        if v:
            rows.append((rm.group(2).strip().lower(), v, "line-through" in rm.group(1)))
    if rows:
        for label, v, _struck in rows:
            if label.startswith("sale"):
                return v, None
        plain = [v for _l, v, struck in rows if not struck]
        if plain:
            return plain[-1], None
        return rows[0][1], None
    return None, "none"


_DWS_TWO_WORD_MAKES = ("LAND ROVER", "ALFA ROMEO", "ASTON MARTIN")
_DWS_TWO_WORD_MODELS = {
    "GRAND CHEROKEE", "GRAND WAGONEER", "GRAND CARAVAN",
    "SANTA FE", "SANTA CRUZ", "LAND CRUISER",
}


def _dws_parse_title(title: str):
    """'2017 FORD F150 SUPERCREW CAB' -> (2017, 'Ford', 'F-150',
    'Supercrew Cab'). DealerCenter titles are ALL CAPS; casing rules
    mirror parseFromUrl's (badge models keep their form)."""
    tokens = (title or "").split()
    year = 2026
    if tokens and re.fullmatch(r"(19|20)\d{2}", tokens[0]):
        year = int(tokens[0])
        tokens = tokens[1:]
    if not tokens:
        return year, "Other", "Vehicle", ""
    upper = [t.upper() for t in tokens]
    make = None
    used = 1
    for cand in _DWS_TWO_WORD_MAKES + ("MERCEDES-BENZ",):
        parts = cand.split()
        if upper[:len(parts)] == [p.upper() for p in parts]:
            make = cand.title().replace("-Benz", "-Benz")
            used = len(parts)
            break
    if make is None:
        raw = upper[0]
        make = raw if raw in ("GMC", "BMW") else tokens[0].title()
    rest = tokens[used:]
    if not rest:
        return year, make, "Vehicle", ""
    mtok = rest[0].upper()
    pair = mtok + " " + (rest[1].upper() if len(rest) > 1 else "")
    if pair in _DWS_TWO_WORD_MODELS:
        model = pair.title()
        rest = rest[2:]
    else:
        fm = re.fullmatch(r"F(\d{3})(SD)?", mtok)
        cxm = re.fullmatch(r"CX(\d+)", mtok)
        if fm:
            model = "F-" + fm.group(1)
        elif cxm:
            model = "CX-" + cxm.group(1)
        elif mtok == "RAV4":
            model = "RAV4"
        elif mtok == "4RUNNER":
            model = "4Runner"
        elif re.search(r"\d", mtok) or len(mtok) <= 3:
            model = mtok
        else:
            model = rest[0].title()
        rest = rest[1:]
    trim = " ".join(t.title() if not re.search(r"\d", t) else t for t in rest)
    trim = re.sub(r"\b(SUV|Sedan|Truck|Coupe)\b", "", trim, flags=re.I)
    trim = " ".join(trim.split())
    return year, make, model, trim


def _dws_field_value(segment: str, field_class: str):
    """The printed value of one vehicle-field-* detail row inside a
    card segment (odometer / transmission), or None."""
    idx = segment.find(field_class)
    if idx < 0:
        return None
    m = re.search(
        r'class="vehicle-info-value"[^>]*>([^<]+)<', segment[idx:idx + 500]
    )
    return m.group(1).strip() if m else None


def parse_dws_listing_html(html: str, base_url: str, default_condition: str, uid: str) -> list:
    """Parse every DealerCenter DWS card in one listing page/fragment.

    Segments are sliced container-to-container so each car's fields
    come from its own card only. Dedupes by VIN, first card wins (the
    load-more fragments repeat occasional cars). Returns car dicts in
    the exact shape the generic strategies produce."""
    if not html:
        return []
    html = html.lstrip("\ufeff")
    origin = ""
    p = urlparse(base_url or "")
    if p.scheme and p.netloc:
        origin = f"{p.scheme}://{p.netloc}"
    starts = [
        (m.start(), m.group(1).upper())
        for m in re.finditer(
            r'<div class="vehicle-container[^"]*"[^>]*data-vehicle-id="vehicle-id-([A-HJ-NPR-Z0-9]{17})"',
            html,
        )
    ]
    cars = []
    seen = set()
    for i, (start, vin) in enumerate(starts):
        if vin in seen or not _DWS_VIN_RE.match(vin):
            continue
        seg = html[start:starts[i + 1][0] if i + 1 < len(starts) else len(html)]

        tm = re.search(r'<a class="vehicle-title" href="([^"]+)"[^>]*>([^<]+)</a>', seg)
        title = tm.group(2).strip() if tm else ""
        detail_url = None
        href = tm.group(1) if tm else None
        if not href:
            hm = re.search(r'href="([^"]*(?:inventory|get-prequalified)/[^"]*)"', seg)
            href = hm.group(1) if hm else None
        if href:
            # AJAX-fragment cards link the /get-prequalified/ twin of
            # the VDP; the detail page lives under /inventory/.
            href = href.replace("/get-prequalified/", "/inventory/")
            detail_url = href if href.startswith("http") else (origin + href if href.startswith("/") else href)

        year, make, model, trim = _dws_parse_title(title)

        stock = None
        sm = re.search(r'data-sn="([^"]+)"', seg)
        if sm and sm.group(1).strip():
            stock = sm.group(1).strip()
        if not stock:
            sm = re.search(r'data-stock-number="([^"]+)"', seg)
            if sm and sm.group(1).strip():
                stock = sm.group(1).strip().rsplit("-", 1)[-1]
        if not stock:
            stock = vin[-8:]

        mileage = None
        odo = _dws_field_value(seg, "vehicle-field-odometer")
        if odo:
            dm = re.search(r"[0-9][0-9,]*", odo)
            if dm:
                mileage = _mileage_int(dm.group(0))
        if mileage is None and (default_condition or "").lower().startswith("new"):
            mileage = 1000

        trans = _dws_field_value(seg, "vehicle-field-transmission")
        transmission = trans.title() if trans else "Automatic"

        photo = None
        im = re.search(r'<img[^>]*class="vehicle-image"[^>]*>', seg)
        if im:
            tag = im.group(0)
            ss = re.search(r'srcset="([^"]+)"', tag)
            if ss:
                best, best_w = None, -1
                for part in ss.group(1).split(","):
                    pm = re.match(r"\s*(\S+)\s+(\d+)w", part.strip())
                    if pm and int(pm.group(2)) > best_w:
                        best, best_w = pm.group(1), int(pm.group(2))
                photo = best
            if not photo:
                sm2 = re.search(r'src="([^"]+)"', tag)
                photo = sm2.group(1) if sm2 else None

        price, price_status = _dws_card_price(seg)

        body_type = "Other"
        if re.search(r"sport utility|\bsuv\b|crossover", title, re.I):
            body_type = "SUV"
        elif re.search(r"truck|pickup|crew cab|supercrew", title, re.I):
            body_type = "Truck"
        elif re.search(r"sedan", title, re.I):
            body_type = "Sedan"
        elif re.search(r"coupe", title, re.I):
            body_type = "Coupe"
        elif re.search(r"minivan|\bvan\b", title, re.I):
            body_type = "Van"

        seen.add(vin)
        cars.append({
            "vin": vin,
            "stock_number": stock,
            "user_id": uid,
            "year": year,
            "make": make,
            "model": model,
            "trim": trim,
            "price": price,
            "price_status": price_status,
            "mileage": mileage,
            "location_name": "Dealership Lot",
            "image_url": photo,
            "photos": [photo] if photo else [],
            "interior_color": None,
            "detail_url": detail_url,
            "color": "Standard",
            "body_type": body_type,
            "transmission": transmission,
            "status": "Available",
            "condition": default_condition,
            "is_active": True,
        })
    return cars


def _dws_listing_meta(html: str, base_url: str):
    """(total_pages, ajax_url) from a DWS listing page. The load-more
    container carries the page count; the AJAX endpoint rides in the
    page's ajaxObject (fallback: the standard WP path)."""
    total = 1
    m = re.search(r'data-total-pages="(\d+)"', html or "")
    if m:
        total = max(1, int(m.group(1)))
    ajax_url = None
    m = re.search(r'"ajaxUrl"\s*:\s*"([^"]+)"', html or "")
    if m:
        ajax_url = m.group(1).replace("\\/", "/")
    if not ajax_url:
        p = urlparse(base_url or "")
        if p.scheme and p.netloc:
            ajax_url = f"{p.scheme}://{p.netloc}/wp-admin/admin-ajax.php"
    return total, ajax_url


def _strip_shared_placeholder_photos(cars: list) -> int:
    """Remove a photo file that is the SOLE photo of 2+ cars in the
    batch (the platform's shared default image — see the section
    header). Returns how many cars were stripped."""
    sole = {}
    for c in cars:
        ph = c.get("photos") or []
        if len(ph) == 1:
            sole.setdefault(ph[0], []).append(c)
    stripped = 0
    for url, owners in sole.items():
        if len(owners) >= 2:
            for c in owners:
                c["photos"] = []
                c["image_url"] = None
                stripped += 1
    return stripped


async def crawl_dws_feed(context, page, base_url: str, default_condition: str, uid: str, limit: int = 0):
    """Enumerate one DealerCenter DWS feed over plain HTTP (the
    platform's own server-render + admin-ajax data path).

    Returns None when the feed is not a DWS listing (the caller falls
    through to the generic browser crawl, unchanged), else
    (cars, complete): complete=False when a later page failed to load,
    which the caller treats like any other crawl error (no stale
    pass). `limit` is a soft stop: no further listing pages are
    fetched once enough cars are in hand."""
    def _snip(t):
        s = re.sub(r"<script.*?</script>|<style.*?</style>", " ", t or "", flags=re.S | re.I)
        s = re.sub(r"<[^>]+>", " ", s)
        return " ".join(s.split())[:240]

    html1 = None
    transport = None
    why = []
    try:
        resp = await context.request.get(base_url, timeout=20000)
        if resp.status == 200:
            t = await resp.text()
            if _dws_is_platform(t):
                html1, transport = t, "request"
            else:
                why.append(
                    f"request: 200 but no DWS fingerprint (len={len(t)}, "
                    f"vehicle-id={'data-vehicle-id' in t})"
                )
        else:
            t = await resp.text()
            why.append(
                f"request: HTTP {resp.status} "
                f"server={resp.headers.get('server', '?')} body={_snip(t)!r}"
            )
    except Exception as e:
        why.append(f"request: {type(e).__name__} {str(e)[:160]}")
    if html1 is None:
        try:
            r = await page.goto(base_url, wait_until="commit", timeout=30000)
            if r is not None and r.status == 404:
                print(f"[-] DealerCenter DWS probe: {base_url} is 404 in the browser too; not a DWS feed.")
                return None
            await asyncio.sleep(2)
            t = await page.content()
            if _dws_is_platform(t):
                html1, transport = t, "browser"
            else:
                why.append(
                    f"browser: no DWS fingerprint (len={len(t)}, "
                    f"vehicle-id={'data-vehicle-id' in t}, url={page.url}, "
                    f"status={r.status if r else '?'}, body={_snip(t)!r})"
                )
        except Exception as e:
            why.append(f"browser: {type(e).__name__} {str(e)[:160]}")
    if html1 is None:
        # Not a DWS feed (every existing site lands here silently-ish):
        # one line so a platform regression is never invisible again.
        print(f"[-] DealerCenter DWS probe: not detected on {base_url} — " + "; ".join(why))
        return None

    total_pages, ajax_url = _dws_listing_meta(html1, base_url)
    cars = parse_dws_listing_html(html1, base_url, default_condition, uid)
    print(
        f"[*] DealerCenter DWS: detected via {transport}; page 1 parsed "
        f"{len(cars)} cars; {total_pages} listing page(s) total."
    )
    seen = {c["vin"] for c in cars}
    complete = True

    async def fetch_fragment(pno: int):
        form = {
            "action": "dws_inventory_vehicles",
            "page_no": str(pno),
            "template_id": "",
            "dg_dcid": "",
            "advance_filter_id": "",
            "make": "",
            "model": "",
            "get_params": "",
        }
        if transport == "request":
            resp = await context.request.post(ajax_url, form=form, timeout=20000)
            if resp.status != 200:
                return None
            return await resp.text()
        return await page.evaluate(
            """async (args) => {
                const params = new URLSearchParams();
                for (const k in args.form) params.set(k, args.form[k]);
                const r = await fetch(args.url, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'},
                    body: params.toString(),
                    credentials: 'same-origin'
                });
                return await r.text();
            }""",
            {"url": ajax_url, "form": form},
        )

    for pno in range(2, total_pages + 1):
        if limit and len(cars) >= limit:
            break
        try:
            frag = await fetch_fragment(pno)
        except Exception as e:
            print(f"[!] DealerCenter DWS: listing page {pno} fetch error: {type(e).__name__} {str(e)[:160]}")
            frag = None
        if not frag:
            print(f"[!] DealerCenter DWS: listing page {pno} came back empty; enumeration incomplete.")
            complete = False
            break
        for c in parse_dws_listing_html(frag, base_url, default_condition, uid):
            if c["vin"] not in seen:
                seen.add(c["vin"])
                cars.append(c)
    return cars, complete


def _parse_dws_vdp(html: str, out: dict) -> dict:
    """DealerCenter DWS VDP: gallery slider photos, the advertised
    final price from the price field, and the spec-row colors /
    odometer / trim. Fills the standard parse_vdp_details contract."""
    # ---- PHOTOS: the car's own gallery slider only. Each item is a
    # .dws-vehicles-slider-item-container whose img carries the 1024w
    # file in data-lazy; cross-sell / recently-viewed thumbs elsewhere
    # on the page never carry the slider's popup class + "- Image N"
    # alt pairing, so they cannot leak in.
    photos = []
    seen_files = set()
    for m in re.finditer(r"<img[^>]+>", html):
        tag = m.group(0)
        if "imagescf.dealercenter.net" not in tag:
            continue
        if "dws-img-with-popup" not in tag and "- Image" not in tag:
            continue
        src = None
        for attr in ("data-lazy", "src"):
            am = re.search(attr + r'="([^"]+)"', tag)
            if am:
                src = am.group(1).replace("&amp;", "&")
                break
        if not src:
            continue
        fname = src.rsplit("/", 1)[-1]
        if fname in seen_files:
            continue
        seen_files.add(fname)
        photos.append(src)
        if len(photos) >= MAX_PHOTOS_PER_VEHICLE:
            break
    out["photos"] = photos

    # ---- PRICE: the VDP price field. data-total-price (vehicle price
    # + dealer fees) is the advertised final figure the dealer prints
    # as the headline; the call-for-price class is the dealer's own
    # no-price state.
    idx = html.find("dws-field-vehicleprice")
    if idx >= 0:
        block = html[idx:idx + 2000]
        if "dws-call-for-price" in block:
            out["price_status"] = "call"
        else:
            m = re.search(r'data-total-price="(\d+)"', block)
            v = _money_int(m.group(1)) if m else None
            if v is None:
                m2 = re.search(r"\$\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,6})", block)
                v = _money_int(m2.group(1)) if m2 else None
            if v:
                out["price"] = v
                out["price_is_final"] = True
                out["price_status"] = None
            else:
                out["price_status"] = "none"
    else:
        out["price_status"] = "call" if "dws-call-for-price" in html else "none"

    # ---- SPEC ROWS: dws-label__<field> + .vehicle-value pairs.
    pairs = {}
    for m in re.finditer(
        r'dws-label__([a-z0-9_]+)"[^>]*>[^<]*</span>\s*'
        r'<span class="vehicle-value">([^<]*)</span>',
        html,
    ):
        pairs.setdefault(m.group(1), m.group(2).strip())
    ext = pairs.get("exteriorcolor")
    if ext and ext != "-":
        out["color"] = ext
    intc = pairs.get("interiorcolor")
    if intc and intc != "-":
        out["interior_color"] = intc
    odo = pairs.get("odometer")
    if odo:
        dm = re.search(r"[0-9][0-9,]*", odo)
        if dm:
            mv = _mileage_int(dm.group(0))
            if mv is not None:
                out["mileage"] = mv
    trim = (pairs.get("trim") or "").upper()
    if re.search(r"SPORT UTILITY|\bSUV\b|CROSSOVER", trim):
        out["body_type"] = "SUV"
    elif re.search(r"PICKUP|CREW CAB", trim):
        out["body_type"] = "Truck"
    elif "SEDAN" in trim:
        out["body_type"] = "Sedan"
    elif "COUPE" in trim:
        out["body_type"] = "Coupe"
    elif "MINIVAN" in trim:
        out["body_type"] = "Van"
    elif "CONVERTIBLE" in trim:
        out["body_type"] = "Convertible"
    elif "HATCHBACK" in trim:
        out["body_type"] = "Hatchback"
    return out


# ==============================================================================
# ==================== RICH DESCRIPTION PAYLOAD (2026-11-10) ===================
# ==============================================================================
# REBUILD ONLY (Matthew, 2026-11-10 — "Build it — rich descriptions",
# perfected in the rebuild before any promotion). The Marketplace
# description's rich format is fed ONLY by what the dealer's own VDP
# publishes — the grounding rule is absolute: a feature, package, or
# claim that is not in this payload never appears in a description.
#
# _extract_vdp_features() is a PURE function over one VDP's raw HTML
# (the same document parse_vdp_details already holds). It NEVER
# raises: any missing or garbled section yields None / empty lists.
# Sources, in the page's own shapes (Dealer.com "vhcliaa" template):
# * highlights — the "Highlighted Features" shortlist
#   (span.vehicle-highlights__label items).
# * all_features — the tabbed feature panes under "All Features".
#   Two tab vocabularies exist across stores (Mechanical/Exterior/
#   Entertainment/Interior/Safety vs Comfort/Convenience/Technology
#   and telematics/...); BOTH flatten to one deduped list. The
#   Charleston store's prose format is handled by keeping only the
#   bolded name ("**Seating capacity**: 6" -> "Seating capacity: 6")
#   and dropping the marketing blurb after it. The "Specs" pane is
#   EXCLUDED by design: it is a measurement table, and the page's
#   own header numbers can contradict it (a Focus header reads
#   28/40 MPG where its Specs pane says 26/36) — spec-table numbers
#   are never republished.
# * packages + claims — from the JSON-LD description prose. Claims
#   are EXACT-PHRASE matches ("No Accidents!" / "One Owner!") on
#   the tag-flattened text — never inferred, never paraphrased.
#   Packages are the "What this vehicle includes:" entries, which
#   arrive as vc_build_package_name <h4>s carrying "($N value)";
#   the name keeps its value in storage (a factory option price,
#   not the car's price) and the RENDERER prints names only.
#   Fallback for descriptions without the <h4> shape: the sentence
#   after the "What this vehicle includes:" marker, split on
#   commas, minus any parenthetical dollar values and minus the
#   trailing feature-prose section.
# * engine_detail / transmission_detail — the MOST SPECIFIC string
#   wins: an "Engine: ..." line inside the feature panes ("Engine:
#   2.0L I-4 DOHC 16-Valve i-VTEC", "ENGINE: 1.0L ECOBOOST SFE")
#   beats the Vehicle Information header pair, whose Honda strings
#   are generic ("V6 Cylinder Engine", "4 Cylinder Engine") and
#   whose Focus engine string ("3 Cylinder Engine") is flatly
#   generic next to the pane's own EcoBoost line. The header pair
#   is the fallback when no pane line exists. "Standard
#   Equipment"-style JSON-LD dumps (new cars) are NOT mined — the
#   panes carry the same content in structured form.

def _vdp_clean_text(fragment: str) -> str:
    """Flatten an HTML fragment to visible text: tags out, entities
    decoded, whitespace collapsed."""
    if not fragment:
        return ""
    t = re.sub(r"<[^>]+>", " ", fragment)
    t = _html_unescape(t)
    return " ".join(t.split())


def _extract_vdp_features(html: str) -> dict:
    """Build the rich-description payload from one VDP's raw HTML.
    Returns the payload dict, or None when the page carries nothing
    usable at all. Never raises."""
    payload = {
        "highlights": [],
        "all_features": [],
        "packages": [],
        "claims": {"no_accidents": False, "one_owner": False},
        "engine_detail": None,
        "transmission_detail": None,
        "fuel_detail": None,
        "drivetrain_detail": None,
        "trim_detail": None,
    }
    try:
        if not html:
            return None
        # Fence to THIS car: the cross-sell rail repeats other cars'
        # blocks (the same scoping the price_status rule applies).
        _cut = len(html)
        for _marker in (
            "vehicles you might like",
            "you may also like",
            "similar vehicles",
            "recommended vehicles",
        ):
            _idx = html.lower().find(_marker)
            if 0 <= _idx < _cut:
                _cut = _idx
        own = html[:_cut]

        _pane_engine = None
        _pane_transmission = None
        _pane_fuel = None
        _pane_drivetrain = None

        # ---- highlights: the labelled shortlist.
        seen_h = set()
        for m in re.finditer(
            r'vehicle-highlights__label"[^>]*>(.*?)</span>', own, re.S
        ):
            t = _vdp_clean_text(m.group(1))
            if t and t.lower() not in seen_h:
                seen_h.add(t.lower())
                payload["highlights"].append(t)
        if len(payload["highlights"]) < 2:
            # SECOND HIGHLIGHT FORM (seen on the newest pages):
            # the shortlist is re-published inside the JSON-LD /
            # build prose as "Key Features:" — a comma run of
            # names, each terminated by its detail sentence
            # ("... comes to life. Blind Spot Information (BSI)
            # System ... senses than ever before. Wireless Apple
            # CarPlay® ..."). A name is the sentence-final chunk
            # ending in a known feature noun; sentences without
            # one are pure blurb and are skipped. Only a small,
            # sane harvest lands (3-25 names) — the shortlist is
            # the render source, and a garbage harvest must
            # never become one.
            _dm = re.search(
                r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>',
                own, re.S | re.I,
            )
            _desc = ""
            if _dm:
                try:
                    _data = json.loads(_dm.group(1).strip())
                except Exception:
                    _data = None
                _items = (
                    _data if isinstance(_data, list)
                    else (_data.get("@graph")
                          if isinstance(_data, dict)
                          and isinstance(_data.get("@graph"), list)
                          else [_data])
                )
                for _it in _items:
                    if (isinstance(_it, dict)
                            and isinstance(_it.get("description"), str)):
                        _desc = _it["description"]
                        break
            _kf = re.search(r"Key Features:\s*(.+)", _desc, re.S)
            if _kf:
                _noun = re.compile(
                    r"(Seat|Seats|Camera|Camera System|System|Monitor|"
                    r"Alert|Assist|Control|Sensing|CarPlay|Android Auto|"
                    r"Bluetooth|Wheel|Wheels|Sunroof|Moonroof|Roof|"
                    r"Mirror|Mirrors|Entry|Start|Gate|Door|Doors|"
                    r"Display|Screen|Audio|Radio|Connectivity|Charging|"
                    r"Lighting|Lights|Headlights|Brakes|Brake Assist|"
                    r"Package|Group)$"
                )
                _harvest = []
                _seen_k = set()
                for _sent in re.split(r"(?<=[.!])\s+", _kf.group(1)):
                    _sent = _sent.strip()
                    if not _sent or len(_sent) > 400:
                        continue
                    _tail = re.split(r"\.\s+", _sent)[-1].strip()
                    _tail = _tail.rstrip(".!").strip()
                    if not _tail or len(_tail) > 60:
                        continue
                    _words = _tail.split()
                    if not (1 <= len(_words) <= 8):
                        continue
                    if not _noun.search(_tail):
                        continue
                    _low = _tail.lower()
                    if _low in _seen_k:
                        continue
                    _seen_k.add(_low)
                    _harvest.append(_tail)
                    if len(_harvest) >= 25:
                        break
                if 3 <= len(_harvest) <= 25:
                    payload["highlights"] = _harvest

        # ---- all features: every tab pane except Specs.
        tabs = re.findall(
            r'feature-tabs__label tab-label">([^<]+)</', own
        )
        seen_f = set()
        for tab in tabs:
            tab = tab.strip()
            if not tab or tab.lower() == "specs":
                continue
            pm = re.search(
                r'id="' + re.escape(tab.replace(" ", "")) + r'"[^>]*>(.*?)(?=<div class="feature-tab|\Z)',
                own,
                re.S,
            )
            if not pm:
                continue
            for lm in re.finditer(r"<li[^>]*>(.*?)</li>", pm.group(1), re.S):
                frag = lm.group(1)
                sm = re.match(
                    r"\s*<strong>(.*?)</strong>(.*)\Z", frag, re.S
                )
                if sm:
                    name = _vdp_clean_text(sm.group(1))
                    rest = _vdp_clean_text(sm.group(2))
                    # Prose format: bolded name, then the fact after
                    # a colon ("Seating capacity: 6"); a blurb with
                    # no colon fact is marketing copy — name only.
                    rm = re.match(r"^:\s*([^.]{1,60})$", rest)
                    item = f"{name}: {rm.group(1).strip()}" if rm else name
                else:
                    item = _vdp_clean_text(frag)
                if not item or len(item) > 200:
                    continue
                # The facts tables ride the same panes as plain
                # "Label: value" items (interior/exterior colors,
                # bed length, MPG, drivetrain...). They are spec
                # data, not features: the render never uses them
                # (the header-block sources win by design — the
                # FOCUS RULE), so they never enter storage. The
                # Engine:/Transmission: items are the ONE
                # exception to the skip: they are skipped HERE
                # (they are not features) but harvested into
                # engine_detail / transmission_detail below,
                # before the header-pair fallback runs.
                _eng = re.match(r"(?i)^engine\s*:\s*(.+)$", item)
                _trn = re.match(r"(?i)^transmission\s*:\s*(.+)$", item)
                if _eng and _eng.group(1).strip():
                    _pane_engine = _eng.group(1).strip()
                if _trn and _trn.group(1).strip():
                    _pane_transmission = _trn.group(1).strip()
                # Fuel facts ride the same panes ("Fuel Type:
                # Regular unleaded", the Charleston prose form
                # included). Harvested like the engine item; the
                # facts-skip below decides feature membership
                # exactly as before (this harvest changes nothing
                # about what lands in all_features).
                _ful = re.match(
                    r"(?i)^fuel(?:\s+type\s*:?|\s*:)\s*(.+)$", item
                )
                if _ful and _ful.group(1).strip() and not _pane_fuel:
                    _pane_fuel = _ful.group(1).strip()
                # Drivetrain facts ride the same panes
                # ("Drivetrain: Electronic On-Demand All-Wheel
                # Drive (AWD)"). Harvested like the fuel item;
                # the facts-skip below already keeps them out of
                # all_features. Stored RAW as drivetrain_detail;
                # the specs build normalizes it to the short
                # listing label (FWD / RWD / AWD / 4WD).
                _drv = re.match(
                    r"(?i)^drivetrain\s*:\s*(.+)$", item
                )
                if _drv and _drv.group(1).strip() and not _pane_drivetrain:
                    _pane_drivetrain = _drv.group(1).strip()
                if re.match(
                    r"(?i)^(engine|transmission|exterior color|"
                    r"interior color|body style|bed length|"
                    r"epa classification|mpg|fuel|drivetrain|"
                    r"passenger capacity|overall length|"
                    r"overall width|overall height|wheelbase|"
                    r"cargo|turning radius|curb weight|gvwr|"
                    r"seating capacity)\s*:",
                    item,
                ):
                    continue
                if item.lower() in seen_f:
                    continue
                seen_f.add(item.lower())
                payload["all_features"].append(item)

        # ---- engine / transmission: the pane HEADER line first
        # (the Focus Options pane leads with a standalone
        # "<p><strong>ENGINE: 1.0L ECOBOOST SFE</strong></p>" — the
        # most specific string on the page, and NOT an <li>, so the
        # list scan above never sees it), then an "Engine: ..." item
        # inside the panes, then the header pair as the fallback.
        # Generic header strings ("V6 Cylinder Engine", "3 Cylinder
        # Engine") never override a specific pane string.
        hm = re.search(
            r"<strong>\s*ENGINE\s*:\s*([^<]{3,80})</strong>", own, re.I
        )
        if hm and hm.group(1).strip():
            payload["engine_detail"] = hm.group(1).strip()
        if payload["engine_detail"] is None and _pane_engine:
            payload["engine_detail"] = _pane_engine
        if payload["transmission_detail"] is None and _pane_transmission:
            payload["transmission_detail"] = _pane_transmission
        info = {}
        for lm, vm in re.findall(
            r'info__label">(.*?)</span>\s*<span class="info__value[^"]*"[^>]*>\s*(.*?)\s*</span>',
            own,
            re.S,
        ):
            k = _vdp_clean_text(lm)
            if k and k not in info:
                info[k] = _vdp_clean_text(vm)
        if payload["engine_detail"] is None and info.get("Engine"):
            payload["engine_detail"] = info["Engine"]
        if payload["transmission_detail"] is None and info.get("Transmission"):
            payload["transmission_detail"] = info["Transmission"]
        # Fuel (2026-11-13): the same precedence as the engine
        # string — a pane header line, then a pane item, then the
        # Vehicle Information pair. Stored RAW as fuel_detail,
        # parallel to engine_detail; the engine-specs build
        # (below) normalizes it to the short display label.
        fm = re.search(
            r"<strong>\s*FUEL(?:\s+TYPE)?\s*:\s*([^<]{3,80})</strong>",
            own,
            re.I,
        )
        if fm and fm.group(1).strip():
            payload["fuel_detail"] = fm.group(1).strip()
        if payload["fuel_detail"] is None and _pane_fuel:
            payload["fuel_detail"] = _pane_fuel
        if payload["fuel_detail"] is None and info.get("Fuel Type"):
            payload["fuel_detail"] = info["Fuel Type"]
        if payload["fuel_detail"] is None and info.get("Fuel"):
            payload["fuel_detail"] = info["Fuel"]
        # Drivetrain (2026-12-06): the same precedence as fuel —
        # a pane header line, then a pane item, then the Vehicle
        # Information pair. Stored RAW as drivetrain_detail,
        # parallel to fuel_detail; the specs build (below)
        # normalizes it and falls back to vPIC when the page
        # never states it.
        dvm = re.search(
            r"<strong>\s*DRIVETRAIN\s*:\s*([^<]{3,80})</strong>",
            own,
            re.I,
        )
        if dvm and dvm.group(1).strip():
            payload["drivetrain_detail"] = dvm.group(1).strip()
        if payload["drivetrain_detail"] is None and _pane_drivetrain:
            payload["drivetrain_detail"] = _pane_drivetrain
        if payload["drivetrain_detail"] is None and info.get("Drivetrain"):
            payload["drivetrain_detail"] = info["Drivetrain"]
        if payload["drivetrain_detail"] is None and info.get("Drive Type"):
            payload["drivetrain_detail"] = info["Drive Type"]
        # Trim (2026-12-08): the page's own full name for the
        # car — the JSON-LD vehicle name ("2025 Kia K5
        # GT-Line") — stored RAW as trim_detail, parallel to
        # drivetrain_detail. The specs build (below) derives
        # the trim tail from it against the car's own
        # year/make/model and falls back to the vPIC decode;
        # conflicting sources leave the trim unset (see
        # _resolve_trim). The JSON-LD blocks sit AFTER the
        # cross-sell fence, so — exactly like the claims loop
        # below — the scan runs over the full document and
        # prefers Vehicle / Car / Product items; the
        # resolution's year/make/model prefix strip fences
        # any other car's name out (it cannot strip, so it
        # yields no candidate).
        _name_hits = []
        for _nm in re.finditer(
            r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>',
            html,
            re.S | re.I,
        ):
            try:
                _ndata = json.loads(_nm.group(1).strip())
            except Exception:
                continue
            _nitems = (
                _ndata if isinstance(_ndata, list)
                else (_ndata.get("@graph")
                      if isinstance(_ndata, dict)
                      and isinstance(_ndata.get("@graph"), list)
                      else [_ndata])
            )
            for _nit in _nitems:
                if (isinstance(_nit, dict)
                        and isinstance(_nit.get("name"), str)
                        and re.match(r"^\d{4}\s+\S",
                                     _nit["name"].strip())):
                    _ntype = str(_nit.get("@type") or "")
                    _name_hits.append(
                        (_ntype in ("Vehicle", "Car", "Product"),
                         _nit["name"].strip())
                    )
        for _typed, _nval in _name_hits:
            if _typed:
                payload["trim_detail"] = _nval
                break
        if payload["trim_detail"] is None and _name_hits:
            payload["trim_detail"] = _name_hits[0][1]

        # ---- claims + packages: the JSON-LD description prose of
        # the subject car's own Product/Vehicle item — the same
        # loop shape parse_vdp_details runs for price.
        desc_raw = ""
        for m in re.finditer(
            r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>',
            html,
            re.S | re.I,
        ):
            try:
                data = json.loads(m.group(1).strip())
            except Exception:
                continue
            if isinstance(data, list):
                items = data
            elif isinstance(data, dict) and isinstance(data.get("@graph"), list):
                items = data["@graph"]
            elif isinstance(data, dict):
                items = [data]
            else:
                items = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                t = str(item.get("@type") or "").lower()
                if t not in ("vehicle", "car", "product") and not item.get(
                    "vehicleIdentificationNumber"
                ):
                    continue
                d = item.get("description")
                if isinstance(d, str) and d.strip():
                    desc_raw = d
                    break
            if desc_raw:
                break
        if desc_raw:
            if "No Accidents!" in desc_raw:
                payload["claims"]["no_accidents"] = True
            if "One Owner!" in desc_raw:
                payload["claims"]["one_owner"] = True
            seen_p = set()
            # NOTE the attribute shape: the dealer's JSON-LD carries
            # class=vc_build_package_name with NO quotes around the
            # value — a pattern demanding the closing quote silently
            # matches nothing and the prose fallback below then
            # harvests commas out of the marketing copy (proven on
            # the 5-car harness: packages came back as sentence
            # fragments). Quotes are optional in the pattern.
            for pm in re.finditer(
                r'vc_build_package_name"?>(.*?)</h4>', desc_raw, re.S
            ):
                name = _vdp_clean_text(pm.group(1))
                if name and name.lower() not in seen_p:
                    seen_p.add(name.lower())
                    payload["packages"].append(name)
            if not payload["packages"]:
                # Prose format (Charleston store): the packages run
                # together after the marker, each carrying its own
                # "($N value)" — the values are the separators.
                # Split ON them (name = text between the previous
                # value and the next value's "("), then stop at the
                # first "Includes ..." detail sentence, which is
                # where the package run ends and feature prose takes
                # over. Parentheticals WITHOUT a dollar figure
                # (e.g. "(compatible with select ...)") belong to a
                # detail and never split.
                dm = re.search(
                    r"What this vehicle includes:\s*(.+)", desc_raw, re.S
                )
                if dm:
                    seg = _vdp_clean_text(dm.group(1))
                    _vals = list(
                        re.finditer(r"\(\$[\d,]+ value\)", seg)
                    )
                    for _vi, _vm in enumerate(_vals):
                        _start = (
                            _vals[_vi - 1].end() if _vi > 0 else 0
                        )
                        _name = seg[_start:_vm.start()].strip()
                        _nxt = (
                            _vals[_vi + 1].start()
                            if _vi + 1 < len(_vals)
                            else len(seg)
                        )
                        _after = seg[_vm.end():_nxt]
                        _im = re.search(
                            r"\bIncludes\b", _after
                        )
                        if _im:
                            _detail = _after[:_im.start()].strip()
                            if _detail and _detail.lower() not in seen_p:
                                seen_p.add(_detail.lower())
                                payload["packages"].append(_detail)
                        if (
                            _name
                            and len(_name) <= 120
                            and _name.lower() not in seen_p
                        ):
                            seen_p.add(_name.lower())
                            payload["packages"].append(_name)
                        if _im:
                            break
    except Exception:
        return None
    if (
        payload["highlights"]
        or payload["all_features"]
        or payload["packages"]
        or payload["engine_detail"]
        or payload["trim_detail"]
    ):
        return payload
    return None


# =============================================================================
# ENGINE SPECS (2026-11-13, Matthew: "im more worried about it
# showing engine size and if its gas/diesel/hybrid more than i am
# the hp"). vdp_features.engine_specs = {"disp_l", "hp", "cyl",
# "fuel"} feeds the rich renderer's engine segment ("3.5L Gas,
# 6 cylinder, 285 HP" — size and fuel lead, HP is the tail).
# Sources and precedence:
# * displacement + cylinders — parsed FIRST from the car's own
#   engine_detail string (the page's own words); the NHTSA vPIC
#   decode of the car's own VIN fills only what the string lacks.
#   A value a previous sync already stored beats a fresh decode
#   (same car, same VIN — verified data is never churned).
# * fuel — the car's own page first (fuel_detail from the VDP,
#   then the engine string's own words), vPIC FuelTypePrimary /
#   ElectrificationLevel as the fallback. Normalized to the
#   short labels Gas / Diesel / Hybrid / Plug-in Hybrid /
#   Electric / Flex Fuel. Never guessed: no source word, no
#   label — the renderer omits it.
# * horsepower — vPIC ONLY (dealer pages state it nowhere:
#   0 of 19 sampled 2026-11-13). HYBRIDS SKIP HP: vPIC reports
#   ENGINE horsepower (a Civic Hybrid decodes 141) against the
#   marketed combined figure (200); printing it unlabelled
#   would mislead, and the "Hybrid" fuel label carries that
#   story honestly.
# * drivetrain (2026-12-06, Jourdan via Matthew: listings
#   must say FWD / 4WD / AWD) — vdp_features.drivetrain, the
#   short label the rich renderer's spec line already reads.
#   The page's own words first (drivetrain_detail, harvested
#   from the VDP panes / Vehicle Information pair exactly
#   like fuel_detail), then a previously stored label, then
#   the same vPIC decode's DriveType. vPIC lumps car-based
#   AWD into its 4WD bucket, which is why the dealer's word
#   wins wherever it speaks; a bare vPIC "4x2" is resolved
#   from the car's platform or left unset (see
#   _drivetrain_from_vpic). Never guessed: no source word,
#   no label — the renderer omits it.
# Fail-open throughout: any decode/network error leaves the
# page-parsed specs (plus any previously stored values) in
# place, and nothing here may fail a car's sync. Each VIN is
# decoded at most once per run (module cache), and VINs whose
# specs are already complete are never decoded at all.
# =============================================================================

_VPIC_BATCH_URL = (
    "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/"
)
_VPIC_CACHE: dict = {}


def _parse_engine_specs(engine_detail):
    """(disp_l, cyl) from the car's own engine string. Pure.
    Displacement: the first "<n>L" figure, sanity-banded.
    Cylinders: a V/I/H configuration token ("V8", "I-4", "H4"),
    an "in-line / straight N" phrase, or "N cylinder(s)/cyl" —
    the shapes the dealer strings actually carry. The valve
    counts that ride the same strings ("24V", "32V") can never
    match: the patterns need the letter BEFORE the number, or
    the number before the word "cylinder". Unparseable pieces
    stay None (vPIC fills them downstream)."""
    s = str(engine_detail or "")
    disp = None
    m = re.search(r"(\d+(?:\.\d+)?)\s*L\b", s, re.I)
    if m:
        try:
            v = float(m.group(1))
            if 0.5 < v < 10.5:
                disp = v
        except ValueError:
            pass
    cyl = None
    for pat in (
        r"(?<![A-Za-z0-9])V-?(\d{1,2})\b",
        r"(?<![A-Za-z0-9])I-?(\d{1,2})\b",
        r"(?<![A-Za-z0-9])H-?(\d{1,2})\b",
        r"(?:in-?line|inline|straight)\s*-?\s*(\d{1,2})\b",
        r"(\d{1,2})\s*-?\s*(?:cyl(?:inder)?s?)\b",
    ):
        m = re.search(pat, s, re.I)
        if m:
            try:
                v = int(m.group(1))
            except ValueError:
                continue
            if 2 <= v <= 16:
                cyl = v
                break
    return disp, cyl


def _normalize_fuel_label(raw):
    """Short display label for a fuel string — from the car's
    own page (fuel_detail / engine string) or from vPIC. The
    order is load-bearing: the specific beats the generic, so
    "Gas/Electric Hybrid" is a Hybrid (never Gas or Electric)
    and "Plug-in Hybrid" is not a plain Hybrid. None when the
    string carries no fuel word we can stand behind."""
    s = str(raw or "").lower()
    if not s:
        return None
    if "plug-in" in s or "plug in" in s or "phev" in s:
        return "Plug-in Hybrid"
    if "hybrid" in s:
        return "Hybrid"
    if "diesel" in s:
        return "Diesel"
    if "flex" in s or "ffv" in s or "e85" in s:
        return "Flex Fuel"
    if "electric" in s:
        return "Electric"
    if "gasoline" in s or "unleaded" in s or re.search(r"\bgas\b", s):
        return "Gas"
    return None


def _normalize_drivetrain(raw):
    """Listing label (FWD / RWD / AWD / 4WD) for a drivetrain
    string — the car's own page words (drivetrain_detail, or an
    explicit token in its trim) or a vPIC DriveType value. AWD
    words win first: car-based systems are marketed as AWD
    even where vPIC lumps them under its 4WD bucket ("Electronic
    On-Demand All-Wheel Drive (AWD)" must never come out 4WD,
    and "4WDemand part-time 4-Wheel Drive" carries no AWD word
    and still lands on 4WD). Ambiguous strings — "4WD/AWD",
    "2WD/4WD", a bare "4x2" — return None rather than a guess;
    the caller may still resolve a bare vPIC 4x2 from the car's
    platform (see _drivetrain_from_vpic)."""
    s = str(raw or "").lower()
    if not s:
        return None
    # A string naming BOTH systems ("2WD/4WD", "4WD/AWD") is a
    # category label or a varies-by-config decode, not this
    # car's configuration — it resolves nothing.
    _has_awd = re.search(
        r"\bawd\b|all[- ]wheel|4matic|quattro|xdrive|sh[- ]awd", s
    )
    _has_4wd = re.search(
        r"\b4wd\b|\b4x4\b|four[- ]wheel|\b4[- ]wheel", s
    )
    _has_2wd = re.search(r"\b2wd\b", s)
    if _has_awd and _has_4wd:
        return None
    if _has_2wd and _has_4wd:
        return None
    if _has_awd:
        return "AWD"
    if _has_4wd:
        return "4WD"
    if re.search(r"\bfwd\b|front[- ]wheel", s):
        return "FWD"
    if re.search(r"\brwd\b|rear[- ]wheel", s):
        return "RWD"
    return None


# The only unibody pickups sold in the US: their 2WD form is
# front-wheel drive, where a body-on-frame truck's is rear.
_UNIBODY_PICKUP_MODELS = ("santa cruz", "maverick", "ridgeline")


def _drivetrain_from_vpic(raw, car):
    """vPIC DriveType -> listing label, with the car's own data
    as the tiebreak. vPIC's precise values (AWD / FWD / RWD)
    stand as decoded. Its 4WD value is a BUCKET that also
    holds car-based AWD (a Lexus NX hybrid decodes "4WD"),
    so an explicit driven-end token in the car's own trim —
    the dealer's word for this car — refines a 4WD decode
    whenever it names something else. A bare "4x2" names an
    axle count, not a driven end: a trim token wins, then the
    unibody-pickup rule, then a truck body reads RWD; anything
    else stays unresolved (None) rather than guessed."""
    label = _normalize_drivetrain(raw)
    if label == "4WD":
        trim_label = _normalize_drivetrain((car or {}).get("trim"))
        if trim_label and trim_label != "4WD":
            return trim_label
    if label:
        return label
    if str(raw or "").strip().lower() != "4x2":
        return None
    label = _normalize_drivetrain((car or {}).get("trim"))
    if label:
        return label
    model = str((car or {}).get("model") or "").lower()
    if any(u in model for u in _UNIBODY_PICKUP_MODELS):
        return "FWD"
    body = str((car or {}).get("body_type") or "").lower()
    if "truck" in body or "pickup" in body:
        return "RWD"
    return None


# =============================================================================
# TRIM (2026-12-08, Matthew: pull the trim off the car's own
# page / decode and put it on the Marketplace listing —
# title and description). vdp_features.trim, the display
# string the helper appends after year/make/model
# ("2025 Kia K5 GT-Line"). Sources, in the Dec 6 specs
# build's precedence:
# * the car's own VDP first — the tail of the page's
#   JSON-LD vehicle name after the car's own year / make /
#   model are stripped from its front (trim_detail,
#   harvested raw by _extract_vdp_features). The tail is
#   the dealer's own words for this exact car, model-
#   variant words included ("350 LUXURY AWD" on a TX,
#   whose stored model is just "TX") — the composed
#   listing title then reads exactly as the dealer names
#   the car.
# * the NHTSA vPIC decode's Trim field as the fallback
#   (the same batched decode the specs build already
#   runs), validated hard: vPIC sometimes files the model
#   variant or a factory code there instead of a trim.
# NEVER GUESSED, exactly like drivetrain: when the page
# and the decode both speak and DISAGREE (a Sienna the
# dealer markets as "Woodland Edition" whose VIN decodes
# "XLE"), the trim stays UNSET — no source is promoted
# over the other on a conflict. A trim a previous sync
# already resolved is kept while no fresh source speaks.
# =============================================================================

def _trim_norm(s):
    """Comparison form: lowercase, non-alnum runs to one
    space, collapsed. "GT-Line" and "GT Line" compare
    equal; casing of the DISPLAY string is untouched."""
    return " ".join(
        re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).split()
    )


def _trim_valid_shape(s):
    """A displayable trim is short prose: 1-5 tokens,
    <= 40 chars, and never carries the car's VIN or a
    URL-slug tail. Anything else is not a trim."""
    if not s:
        return False
    t = " ".join(str(s).split())
    if not t or len(t) > 40:
        return False
    toks = t.split(" ")
    if not (1 <= len(toks) <= 5):
        return False
    if re.search(r"\b[A-HJ-NPR-Z0-9]{17}\b", t):
        return False
    return True


def _trim_from_vdp_name(name, car):
    """Page candidate: the tail of the car's JSON-LD name
    ("2027 Lexus TX 350 LUXURY AWD") after the car's own
    year, make and model are stripped from its front, in
    that order, token by token (case-insensitive). Any
    mismatch — the name does not start with this car's
    year, the make does not follow, the model tokens do
    not prefix the remainder — yields None: where the
    model ends cannot be told, the trim is not guessed.
    The remainder is returned in the page's own casing."""
    car = car or {}
    year = str(car.get("year") or "").strip()
    if not year:
        return None
    toks = str(name or "").split()
    if len(toks) < 2 or toks[0] != year:
        return None
    rest = toks[1:]

    def _strip_prefix(rest, phrase):
        want = str(phrase or "").split()
        if not want or len(rest) < len(want):
            return None
        for i, w in enumerate(want):
            if rest[i].lower() != w.lower():
                return None
        return rest[len(want):]

    rest = _strip_prefix(rest, car.get("make"))
    if rest is None:
        return None
    rest = _strip_prefix(rest, car.get("model"))
    if rest is None:
        return None
    cand = " ".join(rest)
    return cand if _trim_valid_shape(cand) else None


def _trim_from_vpic(raw, car):
    """vPIC Trim -> display trim, validated. The decoder
    sometimes files something that is not a trim at all:
    a bare model number ("350" for an RX), a "series"
    label, or a factory code glued to the model stem
    ("GLC300-4M" for a GLC) — each is rejected, never
    cleaned into a guess."""
    car = car or {}
    t = " ".join(str(raw or "").split())
    if not _trim_valid_shape(t):
        return None
    if re.fullmatch(r"[0-9][0-9,.\s]*", t):
        return None  # a bare number is a model variant
    low = t.lower()
    if "series" in low:
        return None
    if re.search(r"[A-Za-z]+\d+-\d", t):
        return None  # factory code shape ("GLC300-4M")
    norm = _trim_norm(t)
    if norm in (_trim_norm(car.get("make")),
                _trim_norm(car.get("model"))):
        return None  # the make/model itself, not a trim
    _model_first = (
        str(car.get("model") or "").lower().replace("-", " ").split()
        or [""]
    )[0]
    model_letters = re.sub(r"[^a-z]", "", _model_first)
    trim_letters = re.sub(r"[^a-z]", "", low)
    if (len(model_letters) >= 2 and len(trim_letters) > len(model_letters)
            and trim_letters.startswith(model_letters)
            and re.search(r"\d", t)):
        return None  # factory code built on the model stem
    return t


def _resolve_trim(page, vpic, stored):
    """Precedence + the conflict rule. Page and decode
    both present: they agree when either normalized form
    contains the other ("1500 RST" agrees with "RST";
    "350 PREMIUM+ AWD" agrees with "350") and the PAGE's
    words win; a real disagreement ("Woodland Edition"
    vs "XLE") leaves the trim UNSET. Page alone wins;
    with no fresh page word, a previously resolved trim
    stands; the decode fills what nothing else states."""
    if page and vpic:
        pn, vn = _trim_norm(page), _trim_norm(vpic)
        if (pn and vn
                and ((" " + pn + " ") in (" " + vn + " ")
                     or (" " + vn + " ") in (" " + pn + " "))):
            return page
        return None
    if page:
        return page
    if stored and _trim_valid_shape(stored):
        return stored
    if vpic:
        return vpic
    return None


def _specs_is_hybrid(car, engine_detail, fuel_label, electrification):
    """Hybrid for the HP-skip rule: the resolved fuel label,
    the vPIC electrification level, or the word "hybrid" in
    the car's own engine string / model / trim (a Civic Hybrid
    whose decode is missing still skips HP)."""
    if fuel_label in ("Hybrid", "Plug-in Hybrid"):
        return True
    if electrification and "hybrid" in str(electrification).lower():
        return True
    blob = " ".join(
        str(x or "")
        for x in (
            engine_detail,
            (car or {}).get("model"),
            (car or {}).get("trim"),
        )
    )
    return "hybrid" in blob.lower()


def _vpic_num(raw):
    try:
        return float(str(raw).strip())
    except (TypeError, ValueError):
        return None


def _vpic_decode_batch(vins):
    """Decode VINs against NHTSA vPIC (manufacturer Part 565
    submissions; free, no key), up to 50 VINs per POST. Returns
    {VIN: {"disp_l", "hp", "cyl", "fuel", "electrification",
    "drive_raw", "trim_raw"}} with None for every blank the
    decoder leaves. NEVER raises:
    a transport or payload error yields {} for that chunk, and
    the caller falls back to page-parsed specs (fail-open)."""
    from urllib import request as _urlrequest

    out = {}
    todo = []
    seen = set()
    for v in vins or []:
        vin = str(v or "").strip().upper()
        if vin and vin not in seen:
            seen.add(vin)
            todo.append(vin)
    for i in range(0, len(todo), 50):
        chunk = todo[i:i + 50]
        try:
            body = urlencode(
                {"format": "json", "data": ";".join(chunk)}
            ).encode("utf-8")
            req = _urlrequest.Request(
                _VPIC_BATCH_URL,
                data=body,
                headers={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "User-Agent": "AutoLaunch-Scraper/1.0",
                },
            )
            with _urlrequest.urlopen(req, timeout=30) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            for row in (data or {}).get("Results") or []:
                vin = str(row.get("VIN") or "").strip().upper()
                if not vin:
                    continue
                disp = _vpic_num(row.get("DisplacementL"))
                if disp is not None:
                    disp = round(disp, 1)
                    if not (0.5 < disp < 10.5):
                        disp = None
                hp = _vpic_num(row.get("EngineHP"))
                hp = int(hp) if hp and hp > 0 else None
                cyl = _vpic_num(row.get("EngineCylinders"))
                cyl = int(cyl) if cyl and 2 <= cyl <= 16 else None
                elec = str(row.get("ElectrificationLevel") or "")
                if "plug-in" in elec.lower() or "phev" in elec.lower():
                    fuel = "Plug-in Hybrid"
                elif "hybrid" in elec.lower():
                    fuel = "Hybrid"
                else:
                    fuel = _normalize_fuel_label(
                        row.get("FuelTypePrimary")
                    )
                out[vin] = {
                    "disp_l": disp,
                    "hp": hp,
                    "cyl": cyl,
                    "fuel": fuel,
                    "electrification": elec or None,
                    "drive_raw": str(row.get("DriveType") or "") or None,
                    "trim_raw": str(row.get("Trim") or "") or None,
                }
        except Exception as e:
            print(f"[!] vPIC decode warning (non-fatal): {e}")
            continue
    return out


def _specs_coerce_disp(v):
    if isinstance(v, (int, float)) and 0.5 < float(v) < 10.5:
        return float(v)
    return None


def _specs_coerce_int(v, lo, hi):
    if isinstance(v, (int, float)) and lo <= int(v) <= hi:
        return int(v)
    return None


async def _attach_engine_specs(cars) -> int:
    """Build vdp_features.engine_specs for every car in the
    batch that carries a rich payload (see the ENGINE SPECS
    note above for sources and precedence). One batched decode
    serves the whole enrich pass. Returns how many cars got
    specs. Never raises."""
    try:
        targets = [
            c for c in (cars or [])
            if isinstance(c, dict)
            and isinstance(c.get("vdp_features"), dict)
        ]
        if not targets:
            return 0
        plans = []
        need = []
        for car in targets:
            vf = car["vdp_features"]
            existing = vf.get("engine_specs")
            if not isinstance(existing, dict):
                existing = {}
            disp, cyl = _parse_engine_specs(vf.get("engine_detail"))
            if disp is None:
                disp = _specs_coerce_disp(existing.get("disp_l"))
            if cyl is None:
                cyl = _specs_coerce_int(existing.get("cyl"), 2, 16)
            fuel = _normalize_fuel_label(vf.get("fuel_detail"))
            if fuel is None:
                fuel = _normalize_fuel_label(vf.get("engine_detail"))
            if fuel is None:
                fuel = _normalize_fuel_label(existing.get("fuel"))
            hp = _specs_coerce_int(existing.get("hp"), 1, 2000)
            hybrid_pre = _specs_is_hybrid(
                car, vf.get("engine_detail"), fuel, None
            )
            # Drivetrain (2026-12-06): the page's own words
            # first (drivetrain_detail), then a label a previous
            # sync already stored; vPIC fills only what both
            # lack (in the build loop below).
            drive = _normalize_drivetrain(vf.get("drivetrain_detail"))
            if drive is None:
                drive = _normalize_drivetrain(vf.get("drivetrain"))
            # Trim (2026-12-08): the page candidate is derived
            # now (it needs the car's own year/make/model); the
            # decode is consulted while no trim has resolved
            # yet, so the conflict rule runs on both sources
            # before anything is stored (see _resolve_trim).
            page_trim = _trim_from_vdp_name(vf.get("trim_detail"), car)
            stored_trim = vf.get("trim")
            if not isinstance(stored_trim, str) or not stored_trim.strip():
                stored_trim = None
            complete = (
                disp is not None and cyl is not None
                and fuel is not None
                and (hp is not None or hybrid_pre)
            )
            plan = {
                "car": car, "vf": vf, "disp": disp, "cyl": cyl,
                "fuel": fuel, "hp": hp, "hybrid_pre": hybrid_pre,
                "drive": drive,
                "page_trim": page_trim, "stored_trim": stored_trim,
            }
            plans.append(plan)
            if not complete or drive is None or stored_trim is None:
                vin = str(car.get("vin") or "").strip().upper()
                plan["vin"] = vin
                if vin and vin not in _VPIC_CACHE:
                    need.append(vin)
            else:
                plan["vin"] = ""
        decoded = {}
        if need:
            try:
                decoded = await asyncio.to_thread(_vpic_decode_batch, need)
            except Exception as e:
                # _vpic_decode_batch already swallows network errors;
                # belt-and-braces: a dead decoder must cost us the
                # vPIC fields only, never the page-parsed specs.
                print(f"[!] Engine-specs decode failed (page specs kept): {e}")
                decoded = {}
            _VPIC_CACHE.update(decoded)
        built = 0
        for plan in plans:
            vin = plan.get("vin") or ""
            rec = _VPIC_CACHE.get(vin) if vin else None
            if not isinstance(rec, dict):
                rec = {}
            disp = plan["disp"]
            if disp is None:
                disp = rec.get("disp_l")
            cyl = plan["cyl"]
            if cyl is None:
                cyl = rec.get("cyl")
            fuel = plan["fuel"]
            if fuel is None:
                fuel = rec.get("fuel")
            hybrid = _specs_is_hybrid(
                plan["car"],
                plan["vf"].get("engine_detail"),
                fuel,
                rec.get("electrification"),
            )
            # HP: vPIC only, and never on a hybrid (engine-only
            # figure vs the marketed combined number). A value a
            # previous sync stored is vPIC's own for this VIN and
            # is kept when this run decoded nothing fresher.
            hp = None if hybrid else (plan["hp"] or rec.get("hp"))
            specs = {
                "disp_l": disp,
                "hp": hp,
                "cyl": cyl,
                "fuel": fuel,
            }
            if any(v is not None for v in specs.values()):
                plan["vf"]["engine_specs"] = specs
                built += 1
            # Drivetrain lands independently of the engine
            # specs (an EV has a drivetrain and no displacement
            # at all). Written only when resolved — an
            # unresolved car keeps whatever it had, never a
            # placeholder.
            drive = plan.get("drive")
            if drive is None:
                drive = _drivetrain_from_vpic(
                    rec.get("drive_raw"), plan["car"]
                )
            if drive:
                plan["vf"]["drivetrain"] = drive
            # Trim lands independently of the engine specs,
            # like drivetrain: written only when resolved —
            # an unresolved or conflicted car keeps whatever
            # it had, never a placeholder.
            trim = _resolve_trim(
                plan.get("page_trim"),
                _trim_from_vpic(rec.get("trim_raw"), plan["car"]),
                plan.get("stored_trim"),
            )
            if trim:
                plan["vf"]["trim"] = trim
        return built
    except Exception as e:
        print(f"[!] Engine-specs build warning (non-fatal): {e}")
        return 0


def parse_vdp_details(html: str, vin: str, page_url: str) -> dict:
    """Extract gallery photos, advertised final price, and spec colors from a
    DealerOn VDP's raw HTML. Returns a dict; missing pieces stay None/[]."""
    out = {
        "photos": [],
        "price": None,
        "price_status": None,
        "price_is_final": False,
        "color": None,
        "interior_color": None,
        "body_type": None,
        "mileage": None,
    }
    if not html or not vin:
        return out

    # DEALERCENTER DWS (2026-11-05): a VDP from that platform carries
    # none of the DealerOn shapes below (no /inventoryphotos/ sequence,
    # no pricing stack) — it has its own complete extraction. The
    # trigger strings are DWS-only class names, so every other
    # platform's page walks past this branch untouched.
    if "dws-field-vehicleprice" in html or "dws-label__" in html:
        return _parse_dws_vdp(html, out)

    vin_l = vin.lower()
    origin = ""
    if page_url:
        p = urlparse(page_url)
        if p.scheme and p.netloc:
            origin = f"{p.scheme}://{p.netloc}"

    # ---- PHOTOS: /inventoryphotos/<dealerId>/<vin>/ip/<n>.jpg sequence.
    # The /ip/thumbs/ variants (used for OTHER cars' cards) cannot match:
    # the pattern requires digits immediately after /ip/.
    found = {}
    pat = re.compile(
        r"((?:https?:)?//[^\s\"'<>,]+?/inventoryphotos/\d+/" + re.escape(vin_l) + r"/ip/(\d+)\.jpg(?:\?[^\s\"'<>,]+)?"
        r"|/inventoryphotos/\d+/" + re.escape(vin_l) + r"/ip/(\d+)\.jpg(?:\?[^\s\"'<>,]+)?)",
        re.IGNORECASE,
    )
    for m in pat.finditer(html):
        raw = (m.group(1) or "").replace("&amp;", "&").strip()
        num = int(m.group(2) or m.group(3))
        if raw.startswith("//"):
            raw = "https:" + raw
        elif raw.startswith("/"):
            raw = origin + raw
        if not raw.startswith("http"):
            continue
        prev = found.get(num)
        # Prefer the canonical URL carrying the timestamp query.
        if prev is None or ("timestamp=" in raw and "timestamp=" not in prev):
            found[num] = raw
    photos = []
    for num in sorted(found)[:MAX_PHOTOS_PER_VEHICLE]:
        u = hi_res_photo_url(found[num], add_width=True)
        if u and u not in photos:
            photos.append(u)

    # ---- JSON-LD: price / color / bodyType / fallback image list
    jsonld_price = None
    jsonld_images = []
    # PRICE SCOPE (2026-12-04): a JSON-LD price is accepted ONLY from an
    # item bound to THIS car — its vehicleIdentificationNumber equals
    # the requested VIN, or (carrying no VIN) its URL is this page's
    # URL (DealerOn's Product block). The old loop took the first priced
    # vehicle item anywhere in the document: a priced item for a
    # DIFFERENT car (a cross-sell block, a variant template) would land
    # on this car, and a priceless subject item never stopped the scan.
    # Proven live on the 2027 Corvette ZC7000 (call-for-price): stored
    # at $62,620, a BMW 430i's MSRP from elsewhere on the page.
    _vin_u = (vin or "").strip().upper()

    def _norm_url(u):
        return str(u or "").strip().rstrip("/").lower()

    _page_u = _norm_url(page_url)
    _bound_price = None
    _unbound_prices = []
    _saw_vin_item = False
    for m in re.finditer(
        r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>', html, re.S | re.I
    ):
        try:
            data = json.loads(m.group(1).strip())
        except Exception:
            continue
        if isinstance(data, list):
            items = data
        elif isinstance(data, dict) and isinstance(data.get("@graph"), list):
            items = data["@graph"]
        elif isinstance(data, dict):
            items = [data]
        else:
            items = []
        for item in items:
            if not isinstance(item, dict):
                continue
            t = str(item.get("@type") or "").lower()
            if t not in ("vehicle", "car", "product") and not item.get(
                "vehicleIdentificationNumber"
            ):
                continue
            _ivin = str(
                item.get("vehicleIdentificationNumber") or ""
            ).strip().upper()
            if _ivin:
                _saw_vin_item = True
            off = item.get("offers")
            if isinstance(off, list):
                off = off[0] if off else None
            if isinstance(off, dict):
                p = off.get("price")
                if p is None and isinstance(off.get("priceSpecification"), dict):
                    p = off["priceSpecification"].get("price")
                if p is None:
                    p = off.get("lowPrice")
                _cand = _money_int(p)
                if _cand is not None:
                    _iurl = item.get("url") or off.get("url")
                    _bound = bool(
                        (_ivin and _ivin == _vin_u)
                        or (
                            not _ivin
                            and _page_u
                            and _norm_url(_iurl) == _page_u
                        )
                    )
                    if _bound:
                        if _bound_price is None:
                            _bound_price = _cand
                    else:
                        _unbound_prices.append(_cand)
            img = item.get("image")
            if isinstance(img, str):
                jsonld_images.append(img)
            elif isinstance(img, list):
                for e in img:
                    if isinstance(e, str):
                        jsonld_images.append(e)
                    elif isinstance(e, dict) and e.get("url"):
                        jsonld_images.append(e["url"])
            elif isinstance(img, dict) and img.get("url"):
                jsonld_images.append(img["url"])
            if item.get("color") and not out["color"]:
                out["color"] = str(item["color"]).strip()
            if item.get("bodyType") and not out["body_type"]:
                out["body_type"] = str(item["bodyType"]).strip()
            odo = item.get("mileageFromOdometer")
            if odo is not None and out["mileage"] is None:
                if isinstance(odo, dict):
                    odo = odo.get("value")
                mv = _mileage_int(odo)
                if mv is not None:
                    out["mileage"] = mv

    # JSON-LD price resolution (2026-12-04): the subject-bound price
    # wins. Legacy fallback: a page whose vehicle items carry no VIN
    # anywhere and exactly ONE priced vehicle item keeps the old
    # behavior (only one candidate exists, so no cross-car leak is
    # possible). Anything else — above all a subject car whose own
    # structured price is absent — yields NO structured price; another
    # car's number is never borrowed.
    if _bound_price is not None:
        jsonld_price = _bound_price
    elif not _saw_vin_item and len(_unbound_prices) == 1:
        jsonld_price = _unbound_prices[0]

    # ---- MILEAGE fallback: the VDP spec block prints the figure
    # even when the SRP card regex missed it and the JSON-LD carries
    # no odometer (2026-10-23: a 2027 Sentra whose site publishes
    # 442 stored NULL — the SRP pattern required a comma group or
    # 4+ digits, so a bare "442 miles" never matched; the spec
    # block's "MILEAGE 442" has no "miles" suffix at all). First
    # label occurrence wins: the subject car's spec block precedes
    # the "Vehicles You Might Like" cross-sell.
    #
    # FIX (2026-10-28, REBUILD TREE ONLY — production root scraper.py
    # still carries the bug): the old pattern ran over RAW html, so
    # its first "MILEAGE" hit was the CSS selector `.mileage-icon`
    # inside the DealerOn <style> block, and the [^0-9]{0,120} bridge
    # landed on the "5" of the hex color #c5c5c5 in that rule —
    # mileage came out as 5 on ~99.9% of fallback-leg cars (proven
    # in scraper_next's step-1 shadow run, 2,322 of 2,324 cars).
    # The fallback now searches VISIBLE TEXT ONLY (script/style
    # stripped, tags flattened — same treatment as scraper_next's
    # _strip_to_text) with a tight label-to-value bridge, so the
    # match can only be the printed spec block.
    if out["mileage"] is None:
        vis = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", html, flags=re.S | re.I)
        vis = re.sub(r"<[^>]+>", " ", vis)
        vis = " ".join(vis.replace("&nbsp;", " ").split())
        mm = re.search(
            r"(?:MILEAGE|ODOMETER)[^0-9]{0,20}([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,6})",
            vis, re.I)
        if mm:
            out["mileage"] = int(mm.group(1).replace(",", ""))

    if not photos and jsonld_images:
        for u in jsonld_images:
            hu = hi_res_photo_url(u)
            if hu and hu.startswith("http") and hu not in photos:
                photos.append(hu)
            if len(photos) >= MAX_PHOTOS_PER_VEHICLE:
                break
    out["photos"] = photos

    # ---- PRICE: the featured headline element is the advertised final
    # price. On DealerOn pages the JSON-LD offers.price is that same final
    # price (verified: Tucson 11327, Sentra 11222), so JSON-LD counts as
    # final whenever the page carries the DealerOn pricing stack.
    # BUG FIX (2026-10-23): DealerOn renders MULTIPLE
    # .vehiclePricingHighlightAmount elements on new-car VDPs — the FIRST
    # is the "SAVINGS" highlight (a discount figure, e.g. $1,000), a later
    # one is the actual advertised price (e.g. $115,715). First-match
    # extraction stored the discount as the price on 339 new cars.
    # JSON-LD offers.price is the dealer's own structured final price
    # (verified against the stack on used + new) — trust it first; fall
    # back to the LARGEST highlight amount (the price dwarfs the savings).
    #
    # SECTION FENCE (2026-11-05): the highlight scan and the label
    # fallback below read price candidates from THIS car's own section
    # only — the page up to the "Vehicles You Might Like" cross-sell
    # rail, the same scoping the price_status rule further down already
    # applies. Rail cards carry their own pricing stacks (an MSRP
    # highlight for a car that is not this one). Proven live on the
    # 2026 Accord HA4236: in the crawl's fetch the car's own featured
    # amount renders as the text "Call for Price" and its JSON-LD
    # offers.price is empty, so the unfenced highlight scan found only
    # rail amounts and stored a 2013 Elantra's $9,999 MSRP as this
    # car's price. The JSON-LD rung above is deliberately NOT fenced
    # positionally: DealerOn's structured blocks sit in the document
    # footer — after the rail — on every observed page, so a positional
    # cut would break the rung. It is scoped by IDENTITY instead
    # (2026-12-04): only an item bound to this car (VIN match, or the
    # page-URL Product block) may supply the structured price.
    _price_cut = len(html)
    for _marker in (
        "vehicles you might like",
        "you may also like",
        "you might also like",
        "similar vehicles",
        "recommended vehicles",
        "related vehicles",
    ):
        _idx = html.lower().find(_marker)
        if 0 <= _idx < _price_cut:
            _price_cut = _idx
    _own_html = html[:_price_cut]
    # LABEL GUARD (2026-12-04): a highlight amount whose paired
    # vehiclePricingHighlightLabel names an adjustment figure (MSRP /
    # SRP / retail / list / savings / discount / rebate / doc fee) is
    # NEVER a candidate — from any section, fenced or not (Matthew's
    # never-MSRP rule). The fence alone proved brittle: on a fetch
    # variant whose rail heading matched no marker, the max() below
    # took the rail BMW's $62,620 MSRP highlight for the call-for-price
    # Corvette ZC7000. Every rail copy carries the MSRP label, so the
    # guard closes the leak even when the fence misses. Amounts with
    # no paired label keep the old eligibility.
    _hl_bad_label = re.compile(
        r"msrp|\bsrp\b|retail|list\s*price|savings|discount|rebate|doc\s*fee",
        re.I,
    )
    feat_amounts = []
    for m in re.finditer(
        r"vehiclePricingHighlightAmount[^>]*>\s*\$?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,6})",
        _own_html,
    ):
        _lm = re.search(
            r"vehiclePricingHighlightLabel[^>]*>\s*([^<]*)",
            _own_html[m.end():m.end() + 300],
        )
        if _lm and _hl_bad_label.search(_lm.group(1)):
            continue
        _v = _money_int(m.group(1))
        if _v:
            feat_amounts.append(_v)
    feat_price = max(feat_amounts) if feat_amounts else None
    has_stack = (
        feat_price is not None
        or "vehiclePricingStack" in _own_html
        or "priceBlockItemPrice" in _own_html
    )
    if jsonld_price is not None:
        out["price"] = jsonld_price
        out["price_is_final"] = has_stack or bool(feat_amounts)
    elif feat_price:
        out["price"] = feat_price
        out["price_is_final"] = True

    if out["price"] is None:
        # LABEL FALLBACK (Matthew's rule, 2026-10-23): the stored price is
        # the dealer's ADVERTISED FINAL price, whatever they call it —
        # "Moses Price", "Glockner Price", "Internet Price", "Sale Price",
        # "Our Price", "Final Price", "Selling Price"... Scan visible text
        # lines for a price label carrying a $ amount; adjustment lines
        # (MSRP / SRP / retail / savings / discount / rebate / doc fee / payment /
        # estimate / trade) never qualify. The LAST qualifying line wins:
        # the final total sits at the bottom of the pricing stack.
        try:
            # Label and amount usually live in SEPARATE elements, so work
            # on the flattened text: a $ amount qualifies when a "price"
            # label sits within ~80 chars before it (or ~40 after) with no
            # adjustment word in between. Last qualifying amount wins.
            _text = re.sub(r"<script.*?</script>|<style.*?</style>", " ", _own_html, flags=re.S | re.I)
            _text = re.sub(r"<[^>]+>", " ", _text).replace("&nbsp;", " ")
            _text = re.sub(r"\s+", " ", _text)
            _bad = re.compile(r"msrp|\bsrp\b|retail|savings|discount|rebate|doc fee|payment|per mo|/mo|list price|estimate|trade", re.I)
            def _zone_ok(zone):
                # A zone qualifies when its LAST "price" mention comes
                # after its last adjustment word ("Doc Fee +$499 Glockner
                # Price" qualifies; "Moses Price ... MSRP:" does not).
                zl = zone.lower()
                p_idx = zl.rfind("price")
                if p_idx < 0:
                    return False
                b_idx = -1
                for _bm in _bad.finditer(zl):
                    b_idx = max(b_idx, _bm.start())
                return p_idx > b_idx
            _found = None
            _matches = list(re.finditer(r"\$\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,6})", _text))
            for _i, _m in enumerate(_matches):
                _v = _money_int(_m.group(1))
                if not _v:
                    continue
                # Label zone = text since the PREVIOUS $ amount (dense
                # stacks pack adjustments tightly; a wide window would
                # always contain an adjustment word and reject everything).
                _prev_end = _matches[_i - 1].end() if _i > 0 else 0
                _before = _text[max(_prev_end, _m.start() - 80):_m.start()]
                _next_start = _matches[_i + 1].start() if _i + 1 < len(_matches) else len(_text)
                _after = _text[_m.end():min(_next_start, _m.end() + 40)]
                if _zone_ok(_before) or _zone_ok(_after):
                    _found = _v
            if _found:
                out["price"] = _found
                out["price_is_final"] = True
        except Exception:
            pass

    # ---- PRICE STATUS (Matthew, 2026-10-23): distinguish a dealer that
    # deliberately publishes "Call for Price" from one that publishes no
    # price at all. Both states auto-clear on a later scrape when a real
    # numeric price appears.
    if out["price"] is not None:
        out["price_status"] = None
    else:
        _visible_text = re.sub(
            r"<script.*?</script>|<style.*?</style>", " ", html, flags=re.S | re.I
        )
        _visible_text = re.sub(r"<[^>]+>", " ", _visible_text)
        _visible_text = re.sub(r"\s+", " ", _visible_text)
        # Scope to THIS vehicle: DealerOn VDPs end with a "Vehicles You
        # Might Like" cross-sell whose cars are often Call for Price —
        # their state must never leak onto this car (verified live: the
        # Grand Highlander Platinum publishes no price at all, yet its
        # page mentions Call for Price 16 times, all in the cross-sell).
        _cut = len(_visible_text)
        for _marker in (
            "vehicles you might like",
            "you may also like",
            "you might also like",
            "similar vehicles",
            "recommended vehicles",
            "related vehicles",
        ):
            _idx = _visible_text.lower().find(_marker)
            if 0 <= _idx < _cut:
                _cut = _idx
        _main_text = _visible_text[:_cut]
        out["price_status"] = (
            "call" if re.search(r"\bcall\s+for\s+price\b", _main_text, re.I) else "none"
        )

    # ---- RICH DESCRIPTION payload (2026-11-10, REBUILD ONLY —
    # Matthew's rich-descriptions build): everything the emoji
    # description format needs, lifted from the SAME HTML this
    # function already holds — the JSON-LD description (dealer prose
    # carrying the "No Accidents!" / "One Owner!" claims and the
    # "What this vehicle includes:" factory packages), the
    # Highlighted Features shortlist, the tabbed All Features panes,
    # and the Vehicle Information spec pairs. Pure helper; fail-open
    # by contract (it never raises), so a garbled page costs the
    # rich payload and nothing else — price/photos/colors above are
    # already final. The payload lands on scraped_inventory
    # .vdp_features (additive JSONB, 2026-11-10).
    try:
        out["vdp_features"] = _extract_vdp_features(html)
    except Exception:
        out["vdp_features"] = None

    # ---- SPEC LIST colors (DealerOn .info__value blocks), exterior first
    for label, key in (("Exterior Color", "color"), ("Interior Color", "interior_color")):
        if out[key]:
            continue
        m = re.search(
            re.escape(label)
            + r'</span>\s*<span class="info__value[^"]*"[^>]*>\s*([^<]+?)\s*</span>',
            html,
            re.S,
        )
        if m and m.group(1).strip():
            out[key] = m.group(1).strip()

    return out


# ==============================================================================
# ============ PHOTO UNDER-COLLECTION REPAIR (Matthew, 2026-11-05) ============
# ==============================================================================
# DealerOn intermittently serves a STRIPPED VDP variant (proven
# 2026-11-05: the same Accord URL returned a 718,620-char document
# with JSON-LD price null and NO /inventoryphotos/ gallery, vs the
# full 836,066-char document an hour apart; the 2026 Wrangler
# HT70058A sat at one stock render in the database for ~2 weeks of
# bulk crawls while its live VDP carried 21 real photos, and a lone
# "Sync this car" fetch in a fresh context healed it to 20). A bulk
# crawl lands on the stripped variant for some cars and — because the
# push upsert used to write whatever the crawl produced — the thin
# result persisted and re-persisted. Two collection-side repairs,
# neither of which touches posting policy (_usable_photo_count and
# every gate that reads it are unchanged):
#
# * _real_photo_count: a COLLECTION-QUALITY count. A manufacturer's
#   stock render (/assets/stock/...) or a placeholder asset is not a
#   collected gallery, however usable it is as a URL. A photo set
#   with zero real photos is "not really collected".
# * enrich_cars_with_vdp: when a car's VDP parse yields zero real
#   photos (or the fetch failed outright), refetch ONCE in a fresh
#   browser context — the conditions the proven single-car heal ran
#   under — and keep whichever parse found the real gallery.
# * push_batch_to_supabase: a not-really-collected incoming set never
#   replaces a stored set that has real photos (the photo mirror of
#   the manual-price preservation above it).

_VDP_FETCH_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)

_NOT_REAL_PHOTO_MARKERS = (
    "/assets/stock/",
    "photo_unavailable",
    "/missing/",
    "placeholder",
    "assets/no-photo.png",
)


def _real_photo_count(car: dict) -> int:
    """Count REAL collected photos in a record's `photos` list:
    http(s) URLs, deduped by path, excluding stock renders and
    placeholder assets. Collection quality only — posting gates keep
    using _usable_photo_count, whose semantics are unchanged."""
    urls = set()
    v = (car or {}).get("photos")
    if isinstance(v, list):
        for u in v:
            if not isinstance(u, str):
                continue
            u = u.strip()
            if u.startswith("//"):
                u = "https:" + u
            if not (u.startswith("http://") or u.startswith("https://")):
                continue
            low = u.lower()
            if any(m in low for m in _NOT_REAL_PHOTO_MARKERS):
                continue
            if "/static/" in low:
                continue
            urls.add(u.split("?", 1)[0].split("#", 1)[0])
    return len(urls)


async def enrich_cars_with_vdp(context, cars: List[dict]) -> int:
    """Fetch each car's VDP once and fill in the full photo gallery, the
    advertised final price, and spec colors. Any failure leaves the SRP
    values in place (photos fall back to the single SRP photo, hi-res).
    Returns how many cars got a multi-photo gallery."""
    sem = asyncio.Semaphore(VDP_FETCH_CONCURRENCY)
    enriched = 0
    retry_ctx = None

    async def fresh_fetch(url):
        """Refetch one VDP in a brand-new browser context (no cookies
        or state carried from the crawl's shared context) — the
        conditions under which the single-car refresh provably
        collects the full gallery. Lazily creates ONE sibling context
        per enrich call and reuses it for every retry in the batch.
        Returns the HTML or None; never raises."""
        nonlocal retry_ctx
        try:
            if retry_ctx is None:
                browser = getattr(context, "browser", None)
                if browser is None:
                    return None
                retry_ctx = await browser.new_context(
                    user_agent=_VDP_FETCH_UA,
                    viewport={"width": 1920, "height": 1080},
                )
            resp = await retry_ctx.request.get(url, timeout=20000)
            if resp.status == 200:
                return await resp.text()
        except Exception:
            return None
        return None

    async def one(car: dict):
        nonlocal enriched
        fallback = []
        if car.get("image_url"):
            fallback = [hi_res_photo_url(car["image_url"])]
        detail_url = car.get("detail_url")
        if not detail_url:
            if fallback:
                car["photos"] = fallback
            return
        html = None
        async with sem:
            try:
                resp = await context.request.get(detail_url, timeout=20000)
                if resp.status == 200:
                    html = await resp.text()
            except Exception:
                html = None
        if not html:
            # The shared-context fetch failed outright: one fresh-
            # context attempt before settling for the SRP photo.
            async with sem:
                html = await fresh_fetch(detail_url)
        if not html:
            if fallback:
                car["photos"] = fallback
            return
        d = parse_vdp_details(html, car.get("vin") or "", detail_url)
        if _real_photo_count({"photos": d["photos"]}) == 0:
            # Stripped-variant suspect: the page parsed but carries
            # no real gallery (zero photos, or only a stock render /
            # placeholder from the JSON-LD rung). Refetch once in the
            # fresh context and keep the parse that found real photos.
            html2 = None
            async with sem:
                html2 = await fresh_fetch(detail_url)
            if html2:
                d2 = parse_vdp_details(html2, car.get("vin") or "", detail_url)
                if _real_photo_count({"photos": d2["photos"]}) > 0:
                    d = d2
        if d["photos"]:
            car["photos"] = d["photos"]
            car["image_url"] = d["photos"][0]
            if len(d["photos"]) > 1:
                enriched += 1
        elif fallback:
            car["photos"] = fallback
        # Final price wins over the SRP stack value; a non-final VDP price
        # only fills a gap the SRP pass left empty.
        if d["price"] and (d["price_is_final"] or not car.get("price")):
            car["price"] = d["price"]
        # Guard (2026-10-23): a NEW car can never cost under $5,000 — a
        # value below that is an extractor artifact (a discount/payment
        # figure), never a price. Store None (honest "no price") instead.
        if (
            str(car.get("condition") or "").lower().startswith("new")
            and car.get("price")
            and car["price"] < 5000
        ):
            car["price"] = None
        # Keep the dealer-publication state current — with one
        # precedence correction (2026-10-23): a VDP that publishes
        # NO price (call/none) is authoritative over an SRP figure.
        # SRP cards carry teaser/payment numbers that are not the
        # advertised price (a Call-for-Price 2026 Sienna stored
        # $7,998 off its card and posted to Facebook at that
        # figure). When the car's own page says no price is
        # published, there is no price — the app will ask the user
        # to type one (Matthew's no-price rule). Otherwise a numeric
        # price clears the state, and the VDP classification wins
        # over the SRP card's.
        if not d["price"] and d.get("price_status") in ("call", "none"):
            car["price"] = None
            car["price_status"] = d["price_status"]
        elif car.get("price"):
            car["price_status"] = None
        elif d.get("price_status"):
            car["price_status"] = d["price_status"]
        if d["color"]:
            car["color"] = d["color"]
        if d["interior_color"]:
            car["interior_color"] = d["interior_color"]
        if d["body_type"] and (
            not car.get("body_type") or car["body_type"] == "Other"
        ):
            car["body_type"] = d["body_type"]
        # Mileage gap-fill (2026-10-23): the VDP figure only fills a
        # gap the SRP pass left empty — a real SRP number is the
        # dealer's headline figure and always wins.
        if d.get("mileage") is not None and car.get("mileage") is None:
            car["mileage"] = d["mileage"]
        # CARFAX report link (2026-10-29, phase 2): this VDP's own
        # "Show Me the CARFAX" badge, for Used / Certified cars only.
        # The key is set ONLY on a verified find — a no-find leaves it
        # unset, so the push upsert can never erase a link a previous
        # sync captured. A refused link (a report naming a different
        # VIN) goes to the scraper_uncertain review list. Fail-open:
        # nothing in this block may fail the car's sync.
        try:
            if _carfax_in_scope(car):
                cfx = extract_carfax_url(html, car.get("vin") or "", detail_url)
                if cfx.get("url"):
                    car["carfax_url"] = cfx["url"]
                elif cfx.get("reject"):
                    _log_carfax_reject(car, cfx)
        except Exception as e:
            print(f"[!] CARFAX capture warning (non-fatal): {e}")
        # RICH DESCRIPTION payload (2026-11-10): ride the VDP parse
        # onto the car record (stored on scraped_inventory
        # .vdp_features). Set ONLY when the parse found something
        # real — highlights, the full list, packages, a detailed
        # engine string, or the car's JSON-LD name (trim_detail).
        # An empty parse (stripped-variant page, a
        # platform without these blocks) leaves the key unset, so
        # the upsert can never erase a payload a previous sync
        # captured. Fail-open like the CARFAX block above it.
        try:
            _vf = d.get("vdp_features")
            if _vf and (
                _vf.get("highlights")
                or _vf.get("all_features")
                or _vf.get("packages")
                or _vf.get("engine_detail")
                or _vf.get("trim_detail")
            ):
                car["vdp_features"] = _vf
        except Exception as e:
            print(f"[!] Rich-description capture warning (non-fatal): {e}")

    await asyncio.gather(*(one(c) for c in cars), return_exceptions=True)
    # ENGINE SPECS (2026-11-13): one batched vPIC decode for the
    # whole enrich pass fills what the pages don't state (HP
    # above all) and lands engine_specs on each car's payload.
    # Fail-open — a decode outage costs the specs, never the sync.
    try:
        await _attach_engine_specs(cars)
    except Exception as e:
        print(f"[!] Engine-specs warning (non-fatal): {e}")
    if retry_ctx is not None:
        try:
            await retry_ctx.close()
        except Exception:
            pass
    return enriched


# Safety brake for the stale pass: if a single run would deactivate more than
# this fraction of a dealer's active inventory, something is probably wrong
# with the feed itself, so we skip stale marking and log instead.
STALE_MAX_FRACTION = 0.5

# Auto-delete on exit: second belt under the stale brake. Even on a
# healthy crawl, one run never queues more than this many listing
# removals for a user — anything beyond it waits for a later run.
AUTO_DELETE_MAX_PER_RUN = 25

# Bounded auto-retry for failed queue work (2026-11-12, hands-free
# audit #3, scraper parts): a failed price-drift triple or exit
# delete used to be suppressed FOREVER by the producers, so one
# transient Facebook-side failure stranded the work until a human
# re-queued it by hand. Now a failure becomes eligible again after
# a backoff, up to a small total attempt cap, and only when the
# underlying condition still holds at re-check (the drift still
# exists / the car still shows exited). Execution-time verification
# on Facebook is unchanged — this widens ELIGIBILITY only.
PRICE_RETRY_BACKOFF_HOURS = 24
PRICE_RETRY_MAX_ATTEMPTS = 3
EXIT_DELETE_RETRY_BACKOFF_HOURS = 24
EXIT_DELETE_RETRY_MAX_ATTEMPTS = 3
EXIT_DELETE_RETRY_MAX_PER_RUN = 25


def _auto_delete_on_exit_enabled(uid: str) -> bool:
    """user_settings.auto_delete_on_exit_enabled; default ON.

    Only an explicit False disables auto-delete (the app treats the
    flag the same way). A missing column (the additive migration not
    applied yet) or any read error leaves the feature ON.
    """
    try:
        res = (
            db.table("user_settings")
            .select("auto_delete_on_exit_enabled")
            .eq("user_id", uid)
            .limit(1)
            .execute()
        )
        rows = res.data or []
        if rows and rows[0].get("auto_delete_on_exit_enabled") is False:
            return False
    except Exception as e:
        print(
            f"[*] Auto-delete flag unreadable for user {uid[:8]} ({e}); "
            "defaulting to ON."
        )
    return True


def _queue_exit_listing_removals(uid: str, posted_rows: list) -> int:
    """Queue ONE Facebook delete job per exited car whose listing is
    still live (marketplace_posted_at set).

    Writes the exact contract every other producer writes and the
    extension claims: target_channel "facebook", action "delete",
    status "pending", with year/make/model/stock + price stamped on
    the row so the job stays executable now that the inventory row
    is inactive. DEDUPE: a VIN with a pending/processing delete row
    never gets a second one. Capped at AUTO_DELETE_MAX_PER_RUN.
    Failures are logged and swallowed — queueing removals must never
    break the scrape. Returns the number of rows queued.
    """
    if not posted_rows:
        return 0
    if not _auto_delete_on_exit_enabled(uid):
        print(
            f"[*] Auto-delete on exit is OFF for user {uid[:8]}: "
            f"{len(posted_rows)} exited car(s) keep their live listings."
        )
        return 0
    # FREE TIER (2026-12-21): sold-exit removal survives only for
    # the account's one demo car.
    _free_state, _demo_stock = _free_gate_scraper(uid)
    if _free_state is not None:
        posted_rows = [
            r for r in posted_rows
            if _demo_stock and (r.get("stock_number") or r.get("stock_num")) == _demo_stock
        ]
        if not posted_rows:
            return 0
    try:
        existing = (
            db.table("auto_posting_queue")
            .select("vin")
            .eq("user_id", uid)
            .eq("action", "delete")
            .in_("status", ["pending", "processing"])
            .execute()
        ).data or []
        blocked = {r["vin"] for r in existing if r.get("vin")}
    except Exception as e:
        # Without the dedupe read we cannot prove a row is new —
        # skip rather than risk a duplicate delete job.
        print(f"[!] Auto-delete dedupe check failed for user {uid[:8]}: {e}")
        return 0

    rows = []
    skipped_cap = 0
    for r in posted_rows:
        vin = r.get("vin")
        if not vin or vin in blocked:
            continue
        if len(rows) >= AUTO_DELETE_MAX_PER_RUN:
            skipped_cap += 1
            continue
        rows.append(
            {
                "user_id": uid,
                "vin": vin,
                "target_channel": "facebook",
                "action": "delete",
                "status": "pending",
                "year": r.get("year"),
                "make": r.get("make"),
                "model": r.get("model"),
                "stock_num": r.get("stock_number") or r.get("stock_num"),
                # The match price is the price the LISTING carries —
                # the posted price when it is stamped — not the
                # car's current price (see _delete_match_price).
                "price": _delete_match_price(r),
            }
        )
        blocked.add(vin)
    if skipped_cap:
        print(
            f"[!] Auto-delete cap for user {uid[:8]}: {skipped_cap} exited "
            f"listing(s) NOT queued (max {AUTO_DELETE_MAX_PER_RUN} per run). "
            "They will be queued by a later run."
        )
    if not rows:
        return 0
    try:
        db.table("auto_posting_queue").insert(rows).execute()
    except Exception as e:
        print(f"[!] Auto-delete queue insert failed for user {uid[:8]}: {e}")
        return 0
    print(
        f"[✓] Auto-delete for user {uid[:8]}: queued {len(rows)} listing "
        "removal(s) for exited cars."
    )
    return len(rows)


def _cancel_pending_queue_rows_for_exits(uid: str, exited_vins) -> int:
    """Sold-guard (Matthew, 2026-11-30): when cars exit inventory,
    cancel their still-pending POST and UPDATE_PRICE queue rows —
    a car that has sold (or otherwise left) before its queued post
    runs must never be posted, and a pending price edit on a car
    that is gone is moot: for a posted car the exit delete queued
    by _queue_exit_listing_removals is the only job that should
    still run; for a never-posted car cancelling is all that is
    needed. Held rows (awaiting_reel) are included — stock
    NT6927A exited 2026-11-20, its held post row survived 10
    days, and it posted anyway. VERIFY_LISTING rows are
    cancelled too (ghost fix, 2026-12-31): a listing check's
    only consumer is a Luna Repairs proposal for a car in
    inventory — an exited car has nothing to repair, and a
    verdict read before the exit delete runs would race it
    (NT6910A: a price edit minted off a sold car's stale
    record was attempted a day after the car left). DELETE
    and SHARE rows are never touched here (a delete for an
    exited car is exactly what should run). Failures are
    logged and swallowed — cancelling must never break the
    scrape. Returns the number of rows cancelled."""
    vins = [v for v in dict.fromkeys(exited_vins or []) if v]
    if not vins:
        return 0
    ids = []
    try:
        for i in range(0, len(vins), 200):
            chunk = vins[i:i + 200]
            res = (
                db.table("auto_posting_queue")
                .select("id")
                .eq("user_id", uid)
                .in_("vin", chunk)
                .in_("action", ["post", "update_price", "verify_listing"])
                .eq("status", "pending")
                .execute()
            )
            ids.extend(r["id"] for r in (res.data or []) if r.get("id"))
    except Exception as e:
        # Without the read we cannot prove which rows are the
        # exited cars' — cancel nothing rather than guess.
        print(f"[!] Sold-guard cancel read failed for user {uid[:8]}: {e}")
        return 0
    if not ids:
        return 0
    cancelled = 0
    try:
        for i in range(0, len(ids), 200):
            chunk = ids[i:i + 200]
            db.table("auto_posting_queue").delete().in_("id", chunk).execute()
            cancelled += len(chunk)
    except Exception as e:
        print(
            f"[!] Sold-guard cancel delete failed for user {uid[:8]} "
            f"after {cancelled} row(s): {e}"
        )
        return cancelled
    print(
        f"[✓] Sold-guard for user {uid[:8]}: cancelled {cancelled} "
        "pending post/price-edit/listing-check queue row(s) for exited cars."
    )
    return cancelled


# =============================================================================
# ==================== PRICE UPDATES (LISTING PRICE SYNC) ====================
# =============================================================================
# Matthew's ask (2026-11-03): when the dealer's advertised price
# changes on a car whose Marketplace listing is already live, the
# LISTING's price follows automatically. The failure that forced
# this: a Facebook listing keeps its post-time price forever, while
# scraped_inventory.price tracks the dealer's current price — so an
# exit-delete built at the current price failed the helper's strict
# title+price match (the 2020 Lincoln Nautilus: posted at $14,530,
# dealer price later dropped to $12,492, delete failed with the
# helper's own diag strict:0 title:1).
#
# Foundation: scraped_inventory.marketplace_posted_price — the price
# the live listing actually carries. The extension stamps it when a
# post completes and advances it on every successful price update.
# NULL means "no stamped post price" (every car posted before this
# feature) and every consumer falls back to the current price —
# exactly the pre-feature behavior.
#
# This pass queues ONE action "update_price" row per drifted car:
# price = the NEW (current) price the listing should show,
# update_from_price = the price the listing still shows. NOT A POST:
# by Matthew's rule a price update never counts toward the daily
# post cap, the usage counters, or post pacing — the extension
# claims the action with the same exemptions "share" carries, and
# nothing in this feature ever stamps marketplace_posted_at.
PRICE_UPDATE_MAX_PER_RUN = 25


def _delete_match_price(row):
    """The price a delete job must match on Facebook: the price the
    listing was posted at (marketplace_posted_price) when it is
    known, else the car's current price. Pure."""
    posted = (row or {}).get("marketplace_posted_price")
    if posted is not None:
        return posted
    return (row or {}).get("price")


def _price_update_queue_rows(uid, inv_rows, blocked_vins, failed_rows, now=None):
    """Pure drift selection: which inventory rows earn a price-update
    job, and the exact queue payloads for them.

    A row qualifies when its listing is live (marketplace_posted_at
    set), the car is still active, a posted price is stamped, the
    current price is a real positive number, and the two differ.
    blocked_vins (a live update_price or delete row already exists
    for the VIN — a car with a live delete NEVER gets an update) and
    failed_rows (the user's failed update_price rows) are honored:
    an identical (vin, from_price, to_price) triple that failed
    before is suppressed only while it is not retry-eligible — it
    becomes eligible again once its newest failure is at least
    PRICE_RETRY_BACKOFF_HOURS old and the triple has fewer than
    PRICE_RETRY_MAX_ATTEMPTS failures (bounded retry, 2026-11-12;
    before this, one failure suppressed the drift forever). Because
    inv_rows are read fresh, a retried drift is one that still
    exists right now; a NEW drift to a different price is a
    different triple and was never suppressed.
    Capped at PRICE_UPDATE_MAX_PER_RUN; the rest simply qualify
    again next run. Returns queue-row dicts in the producers' shared
    contract."""
    if now is None:
        now = datetime.now(timezone.utc)
    attempts = {}
    last_fail = {}
    for q in failed_rows or []:
        if q.get("update_from_price") is None or q.get("price") is None:
            continue
        key = (q.get("vin"), int(q["update_from_price"]), int(q["price"]))
        attempts[key] = attempts.get(key, 0) + 1
        ts = q.get("executed_at") or q.get("created_at")
        if ts and (key not in last_fail or ts > last_fail[key]):
            last_fail[key] = ts
    backoff = timedelta(hours=PRICE_RETRY_BACKOFF_HOURS)
    rows = []
    for r in inv_rows or []:
        vin = r.get("vin")
        if not vin or vin in blocked_vins:
            continue
        if not r.get("marketplace_posted_at"):
            continue
        if r.get("is_active") is not True:
            continue
        posted_price = r.get("marketplace_posted_price")
        current_price = r.get("price")
        if posted_price is None or current_price is None:
            continue
        try:
            posted_i = int(posted_price)
            current_i = int(current_price)
        except (TypeError, ValueError):
            continue
        if current_i <= 0 or posted_i <= 0 or abs(current_i - posted_i) < 500:
            continue
        fail_key = (vin, posted_i, current_i)
        if attempts.get(fail_key, 0) >= PRICE_RETRY_MAX_ATTEMPTS:
            continue
        if attempts.get(fail_key, 0) >= 1:
            last = _parse_job_ts(last_fail.get(fail_key))
            if last is None or now - last < backoff:
                continue
        if len(rows) >= PRICE_UPDATE_MAX_PER_RUN:
            continue
        rows.append(
            {
                "user_id": uid,
                "vin": vin,
                "target_channel": "facebook",
                "action": "update_price",
                "status": "pending",
                "year": r.get("year"),
                "make": r.get("make"),
                "model": r.get("model"),
                "stock_num": r.get("stock_number") or r.get("stock_num"),
                "price": current_i,
                "update_from_price": posted_i,
            }
        )
        blocked_vins.add(vin)
    return rows


def _exit_delete_retry_rows(uid, inv_rows, queue_rows, now):
    """Pure core of the exit-delete bounded retry: from this user's
    inventory rows and queue rows, return fresh delete rows for cars
    that STILL show exited (is_active False with a posted stamp) and
    whose past delete failures are retry-eligible: at least one
    failed attempt, fewer than EXIT_DELETE_RETRY_MAX_ATTEMPTS, and
    the newest failure at least EXIT_DELETE_RETRY_BACKOFF_HOURS old.
    Cars with a live (pending/processing) or completed delete are
    never re-queued (VIN discipline, exactly the producer's dedupe).
    Row shape is copied verbatim from
    _queue_exit_listing_removals, including the match price."""
    live_vins = set()
    completed_vins = set()
    attempts = {}
    last_fail = {}
    for q in queue_rows or []:
        if q.get("action") != "delete":
            continue
        vin = q.get("vin")
        if not vin:
            continue
        status = q.get("status")
        if status in ("pending", "processing"):
            live_vins.add(vin)
        elif status == "completed":
            completed_vins.add(vin)
        elif status == "failed":
            attempts[vin] = attempts.get(vin, 0) + 1
            ts = q.get("executed_at") or q.get("created_at")
            if ts and (vin not in last_fail or ts > last_fail[vin]):
                last_fail[vin] = ts
    backoff = timedelta(hours=EXIT_DELETE_RETRY_BACKOFF_HOURS)
    rows = []
    for r in inv_rows or []:
        vin = r.get("vin")
        if not vin:
            continue
        if r.get("is_active") is not False or not r.get("marketplace_posted_at"):
            continue
        if vin in live_vins or vin in completed_vins:
            continue
        n = attempts.get(vin, 0)
        if n < 1 or n >= EXIT_DELETE_RETRY_MAX_ATTEMPTS:
            continue
        last = _parse_job_ts(last_fail.get(vin))
        if last is None or now - last < backoff:
            continue
        rows.append({
            "user_id": uid,
            "vin": vin,
            "target_channel": "facebook",
            "action": "delete",
            "status": "pending",
            "year": r.get("year"),
            "make": r.get("make"),
            "model": r.get("model"),
            "stock_num": r.get("stock_number") or r.get("stock_num"),
            "price": _delete_match_price(r),
        })
    return rows


def _queue_exit_delete_retries(uid: str) -> int:
    """Queue bounded retries for failed exit-deletes whose cars still
    show exited. Runs after a clean full crawl of this user (the
    crawl just proved the current lot, so a car still is_active=False
    with a posted stamp is still exited). Honors the same
    auto-delete-on-exit toggle as the original producer. Fail-open:
    any error queues nothing."""
    try:
        inv_rows = []
        page_size = 1000
        offset = 0
        while True:
            res = (
                db.table("scraped_inventory")
                .select("vin, year, make, model, price, stock_number, is_active, marketplace_posted_at, marketplace_posted_price")
                .eq("user_id", uid)
                .eq("is_active", False)
                .order("vin")
                .range(offset, offset + page_size - 1)
                .execute()
            )
            page = res.data or []
            inv_rows.extend(r for r in page if r.get("vin"))
            if len(page) < page_size:
                break
            offset += page_size
        if not inv_rows:
            return 0
        # FREE TIER (2026-12-21): sold-exit delete retries survive
        # only for the account's one demo car.
        _free_state, _demo_stock = _free_gate_scraper(uid)
        if _free_state is not None:
            inv_rows = [r for r in inv_rows if _demo_stock and r.get("stock_number") == _demo_stock]
            if not inv_rows:
                return 0
        if not _auto_delete_on_exit_enabled(uid):
            print(
                f"[*] Auto-delete on exit is OFF for user {uid[:8]}: "
                "failed exit-deletes are not retried."
            )
            return 0
        queue_rows = (
            db.table("auto_posting_queue")
            .select("vin, action, status, created_at, executed_at")
            .eq("user_id", uid)
            .eq("action", "delete")
            .execute()
        ).data or []
        rows = _exit_delete_retry_rows(
            uid, inv_rows, queue_rows, datetime.now(timezone.utc)
        )[:EXIT_DELETE_RETRY_MAX_PER_RUN]
        if not rows:
            return 0
        db.table("auto_posting_queue").insert(rows).execute()
        print(
            f"[✓] Exit-delete retry for user {uid[:8]}: queued "
            f"{len(rows)} fresh delete row(s) for still-exited cars "
            "whose earlier delete failed."
        )
        return len(rows)
    except Exception as e:
        print(f"[!] Exit-delete retry pass failed for user {uid[:8]}: {e}")
        return 0


def _queue_price_updates(uid: str) -> int:
    """Queue one price-update job per live listing whose dealer price
    has drifted from the price it posted at.

    Runs after a clean crawl (the caller guarantees it): is_active is
    fresh, and the stale pass has already queued deletes for this
    run's exits — those cars are inactive here and never qualify.
    Failures are logged and swallowed — queueing price updates must
    never break the scrape. Returns the number of rows queued."""
    try:
        inv_rows = []
        page_size = 1000
        offset = 0
        while True:
            res = (
                db.table("scraped_inventory")
                .select("vin, year, make, model, price, stock_number, is_active, marketplace_posted_at, marketplace_posted_price")
                .eq("user_id", uid)
                .eq("is_active", True)
                .order("vin")
                .range(offset, offset + page_size - 1)
                .execute()
            )
            rows = res.data or []
            inv_rows.extend(r for r in rows if r.get("vin"))
            if len(rows) < page_size:
                break
            offset += page_size
        if not inv_rows:
            return 0
        # FREE TIER (2026-12-21): price sync survives only for the
        # account's one demo car; every other free car is frozen.
        _free_state, _demo_stock = _free_gate_scraper(uid)
        if _free_state is not None:
            inv_rows = [r for r in inv_rows if _demo_stock and r.get("stock_number") == _demo_stock]
            if not inv_rows:
                return 0
        # Dedupe reads: without them we cannot prove a row is new —
        # skip rather than risk a duplicate job (the auto-delete
        # pass's discipline).
        live = (
            db.table("auto_posting_queue")
            .select("vin")
            .eq("user_id", uid)
            .in_("action", ["update_price", "delete"])
            .in_("status", ["pending", "processing"])
            .execute()
        ).data or []
        blocked = {r["vin"] for r in live if r.get("vin")}
        failed = (
            db.table("auto_posting_queue")
            .select("vin, update_from_price, price, created_at, executed_at")
            .eq("user_id", uid)
            .eq("action", "update_price")
            .eq("status", "failed")
            .execute()
        ).data or []
        failed_rows = [r for r in failed if r.get("vin")]
    except Exception as e:
        print(f"[!] Price-update pass failed for user {uid[:8]}: {e}")
        return 0
    rows = _price_update_queue_rows(uid, inv_rows, blocked, failed_rows)
    if not rows:
        return 0
    try:
        db.table("auto_posting_queue").insert(rows).execute()
    except Exception as e:
        print(f"[!] Price-update queue insert failed for user {uid[:8]}: {e}")
        return 0
    print(
        f"[✓] Price updates for user {uid[:8]}: queued {len(rows)} "
        "listing price update(s)."
    )
    return len(rows)

# =============================================================================
# ==================== AUTO-POST (LOCATION x CONDITION) ======================
# =============================================================================
# Matthew's ask (2026-10-25): the auto poster takes a location x
# condition filter from user_settings and queues EVERY matching car
# that has never been posted — new arrivals and the existing backlog
# alike — paced by the user's daily post limit. Before this pass the
# auto-post switch existed in the app but nothing ever queued cars
# automatically; this pass is the implementation. The guards mirror
# the app's queueing rules exactly: never sold, never no-price,
# never missing a Facebook-required color, and the real-photo count
# must meet the user's minimum-photos choice. Fail-open throughout:
# a failure here must never break the scrape.

def _usable_photo_count(car: dict) -> int:
    """Count REAL photos the way the app does: usable http(s) URLs
    across image_url + photos + custom_photo_urls, deduped, skipping
    /static/ paths and the no-photo fallback asset."""
    urls = set()

    def add(u):
        if not isinstance(u, str):
            return
        u = u.strip()
        if not u:
            return
        if u.startswith("//"):
            u = "https:" + u
        if not (u.startswith("http://") or u.startswith("https://")):
            return
        if "/static/" in u:
            return
        # Normalize for counting: the same photo served at several
        # sizes differs only in the query string (?width=800 vs
        # ?width=1200) and must count ONCE, and a placeholder URL
        # carrying a query string ("no-photo.png?width=...") must
        # still be recognized as the placeholder.
        path = u.split("?", 1)[0].split("#", 1)[0]
        if path.endswith("assets/no-photo.png"):
            return
        urls.add(path)

    add(car.get("image_url"))
    for key in ("photos", "custom_photo_urls"):
        v = car.get(key)
        if isinstance(v, list):
            for u in v:
                add(u)
    return len(urls)


def _condition_matches(condition: str, selected: list) -> bool:
    """Empty selection = every condition. Stored values are 'New',
    'Used', 'Certified Pre-Owned'; matching is by prefix so small
    label drift never silently excludes a whole condition."""
    if not selected:
        return True
    c = (condition or "").strip().lower()
    for s in selected:
        sl = str(s).strip().lower()
        if sl == "new" and c.startswith("new"):
            return True
        if sl == "used" and c.startswith("used"):
            return True
        if sl.startswith("certified") and c.startswith("certified"):
            return True
    return False


def _auto_post_allowed_locations(settings_row: dict):
    """None = all locations. Otherwise the set of RAW location names
    the selected DISPLAY locations cover: a selected location-group
    name expands to its members (the same location_groups mapping
    the app and Luca use); an ungrouped name is its own raw name."""
    selected = settings_row.get("auto_post_locations")
    if not isinstance(selected, list) or not selected:
        return None
    members_by_name = {}
    groups = settings_row.get("location_groups")
    if isinstance(groups, list):
        for g in groups:
            if isinstance(g, dict) and g.get("name"):
                members_by_name[str(g["name"])] = [
                    str(m) for m in (g.get("members") or [])
                ]
    allowed = set()
    for name in selected:
        n = str(name)
        if n in members_by_name:
            allowed.update(members_by_name[n])
        else:
            allowed.add(n)
    return allowed


def _teammate_blocked_vins(uid: str) -> set:
    """DEALERSHIP DUPLICATE GUARD (Matthew, 2026-10-27): the set of
    VINs this user's auto-post pass must not queue because a TEAMMATE
    in the same dealership already has the car on Marketplace, or is
    about to put it there.

    "Live on Marketplace" is the app's own derivation: the
    teammate's inventory row carries marketplace_posted_at — the
    helper stamps it when a post completes and CLEARS it when a
    delete completes, so a car a teammate posted and later took down
    is free again. A teammate's live (pending/processing)
    marketplace queue row blocks too, so two members whose passes
    run in the same window can't both queue the same car.

    Scope: OTHER members of the user's own dealership only, and
    only while the dealership's block_teammate_autopost toggle is
    ON (the default; the leader can turn it off). The user's OWN
    posts and queue rows never enter the set — auto delete & repost
    of one's own listings is untouched, and manual posting never
    comes through this pass at all. Solo users (no membership row)
    return an empty set after a single read, so their pass behaves
    exactly as before. Fail-open throughout, like the rest of this
    pass: any read error logs and returns the empty set — the guard
    must never break or shrink a pass it couldn't check.
    """
    try:
        m = (
            db.table("dealership_account_members")
            .select("dealership_id")
            .eq("user_id", uid)
            .limit(1)
            .execute()
        ).data or []
        if not m:
            return set()
        dealer_id = m[0].get("dealership_id")
        if not dealer_id:
            return set()
        d = (
            db.table("dealership_accounts")
            .select("block_teammate_autopost")
            .eq("id", dealer_id)
            .limit(1)
            .execute()
        ).data or []
        if not d or d[0].get("block_teammate_autopost") is False:
            return set()
        mates = (
            db.table("dealership_account_members")
            .select("user_id")
            .eq("dealership_id", dealer_id)
            .execute()
        ).data or []
        mate_ids = [
            r["user_id"] for r in mates
            if r.get("user_id") and r["user_id"] != uid
        ]
        if not mate_ids:
            return set()
        blocked = set()
        # Teammates' live listings: posted and not since deleted
        # (a completed delete cleared the stamp). Paginated like
        # every wide read in this pass — past 1,000 rows the silent
        # PostgREST cap would hide live cars.
        _off = 0
        while True:
            _page = (
                db.table("scraped_inventory")
                .select("vin, marketplace_posted_at")
                .in_("user_id", mate_ids)
                .order("user_id")
                .order("vin")
                .range(_off, _off + 999)
                .execute()
            ).data or []
            for r in _page:
                if r.get("vin") and r.get("marketplace_posted_at"):
                    blocked.add(r["vin"])
            if len(_page) < 1000:
                break
            _off += 1000
        # Teammates' live marketplace queue rows: the same-window
        # race guard, mirroring the per-user live-job guard above
        # widened to the dealership.
        _off = 0
        while True:
            _page = (
                db.table("auto_posting_queue")
                .select("vin")
                .in_("user_id", mate_ids)
                .eq("target_channel", "marketplace")
                .in_("status", ["pending", "processing"])
                .order("vin")
                .order("id")
                .range(_off, _off + 999)
                .execute()
            ).data or []
            for r in _page:
                if r.get("vin"):
                    blocked.add(r["vin"])
            if len(_page) < 1000:
                break
            _off += 1000
        return blocked
    except Exception as e:
        print(
            f"[!] Dealership duplicate guard read failed for user "
            f"{uid[:8]} (non-fatal; guard off for this pass): {e}"
        )
        return set()


REEL_BUFFER_TARGET = 10


def _reel_buffer_fill(uid: str) -> int:
    """RENDER BUFFER (Matthew, 2026-11-30): how many of this user's
    reel buffer slots are already taken — distinct cars that are
    still active in inventory, still have a pending marketplace
    post, and already hold a live (queued / generating / ready)
    reel. The box top-up watcher (reel_buffer_topup.py) keeps the
    same count under the same definition. Raises on a failed read:
    the caller picks the fallback."""
    pending = set()
    _off = 0
    while True:
        _page = (
            db.table("auto_posting_queue")
            .select("vin")
            .eq("user_id", uid)
            .eq("status", "pending")
            .eq("action", "post")
            .eq("target_channel", "marketplace")
            .order("vin")
            .range(_off, _off + 999)
            .execute()
        ).data or []
        for r in _page:
            if r.get("vin"):
                pending.add(r["vin"])
        if len(_page) < 1000:
            break
        _off += 1000
    if not pending:
        return 0
    live = set()
    _pending = sorted(pending)
    for _i in range(0, len(_pending), 200):
        _rows = (
            db.table("vin_reels")
            .select("vin")
            .eq("user_id", uid)
            .in_("vin", _pending[_i:_i + 200])
            .in_("status", ["queued", "generating", "ready"])
            .execute()
        ).data or []
        for r in _rows:
            if r.get("vin"):
                live.add(r["vin"])
    if not live:
        return 0
    fill = 0
    _live = sorted(live)
    for _i in range(0, len(_live), 200):
        _rows = (
            db.table("scraped_inventory")
            .select("vin")
            .eq("user_id", uid)
            .eq("is_active", True)
            .in_("vin", _live[_i:_i + 200])
            .execute()
        ).data or []
        fill += len({r["vin"] for r in _rows if r.get("vin")})
    return fill


def _reels_allowed_scraper(uid: str, s) -> bool:
    """VIN REELS TIER GATE (Matthew, 2026-12-21): Self Post gets no
    videos — a 'post'-tier account never has a poster reel render
    queued for it and its marketplace rows are never held awaiting
    one. Mirrors the app's tierAllows("vin_reels")
    (TIER_FEATURES.vin_reels = "automate") with the same resolution
    order as _sync_cooldown_hours: owners exempt (full kit); a live
    usage-model trial runs full Automate from day 1; a staged
    trial's phase 1 resolves to 'post' (locked, exactly like the
    app's Reel button) and phase 2 to 'group'; a dealership-covered
    member resolves at the dealership's flavor; everyone else at
    their stored tier through _resolve_tier_scraper (absent -> post,
    legacy values -> automate). An elapsed or stamp-less trial falls
    through to coverage / the stored tier, like the cadence mirror.
    Never raises: any surprise answers True (the pre-gate behavior)
    rather than starving an Automate account's reels on a bug."""
    try:
        if uid in OWNER_USER_IDS:
            return True
        if not s:
            return True
        # FREE TIER (2026-12-21): no renders for free accounts —
        # the one demo reel is inserted by the app itself.
        if s.get("billing_status") == "free":
            return False
        if s.get("billing_status") == "trialing":
            ends = _parse_job_ts(s.get("trial_ends_at"))
            now = datetime.now(timezone.utc)
            if ends is not None and now < ends:
                if s.get("trial_model") == TRIAL_USAGE_MODEL:
                    return True
                phase = _trial_phase_scraper(
                    s.get("trial_started_at"), s.get("trial_ends_at"), now
                )
                if phase == 1:
                    return False
                return True
        covered = _dealership_covered(uid)
        if covered is not None:
            return covered == "group"
        return _resolve_tier_scraper(s.get("plan_tier")) != "post"
    except Exception:
        return True


def _queue_reel_jobs(uid: str, holds) -> None:
    """VIN REELS PHASE 2 (Matthew, 2026-11-05): ensure every car
    whose marketplace row was just queued HELD (awaiting_reel)
    has a live poster reel job behind it. A car with a live
    (queued / generating / ready) reel already — poster OR
    manual — gets no second row: the worker's hold
    reconciliation keys off the latest reel for the VIN
    regardless of source, and a ready manual reel is attachable
    as-is. Never raises: the auto-post pass is a never-raise
    surface, and a missed insert leaves the hold to the
    worker's 60-minute stale sweep, which releases the post
    flagged rather than starving it."""
    try:
        vins = [v for v, _stk in holds]
        live = (
            db.table("vin_reels")
            .select("vin")
            .eq("user_id", uid)
            .in_("vin", vins)
            .in_("status", ["queued", "generating", "ready"])
            .execute()
        ).data or []
        have = {r.get("vin") for r in live if r.get("vin")}
        # RENDER BUFFER GATE (Matthew, 2026-11-30): a pass never
        # pushes the user's ready-or-in-flight reels past
        # REEL_BUFFER_TARGET — a 200-car sync used to queue 200
        # renders, most for cars that would sell, exit, or sit for
        # weeks before posting. Holds past the cap keep their
        # queue rows untouched; the box top-up watcher enqueues
        # their renders later, in true post-queue order, as
        # earlier reels are consumed. A failed fill read falls
        # back to counting only this pass's own inserts, so even
        # blind the pass adds at most REEL_BUFFER_TARGET renders.
        try:
            fill = _reel_buffer_fill(uid)
        except Exception:
            fill = 0
        capped = 0
        for v, stk in holds:
            if v in have:
                continue
            if fill >= REEL_BUFFER_TARGET:
                capped += 1
                continue
            try:
                db.table("vin_reels").insert({
                    "user_id": uid,
                    "vin": v,
                    "stock_number": stk,
                    "source": "poster",
                    "status": "queued",
                }).execute()
                have.add(v)
                fill += 1
            except Exception:
                # The partial unique index allows one live
                # (queued/generating) row per (user, VIN): a
                # racing pass inserted it first. The hold
                # resolves through that row — nothing to do.
                pass
        if capped:
            print(
                f"[*] VIN reel buffer for user {uid[:8]}: {capped} "
                f"held car(s) left for the top-up watcher "
                f"(buffer at {REEL_BUFFER_TARGET})."
            )
    except Exception as e:
        print(f"[!] VIN reel job queue warning for user {uid[:8]} (non-fatal): {e}")


def _auto_post_filtered(uid: str, only_vins=None) -> int:
    """Queue post jobs for every unposted car matching the user's
    location x condition filter, up to today's remaining daily
    allowance. Returns the number of CARS queued. Never raises.
    only_vins (scoped syncs, decision D2): when given, only cars the
    crawl actually saw this run may queue — a scoped sync never posts
    stale candidates from sections it did not crawl."""
    try:
        res = (
            db.table("user_settings")
            .select("auto_post_enabled, auto_post_min_photos, auto_post_locations, auto_post_conditions, location_groups, daily_post_limit, channel_instagram_enabled, channel_tiktok_enabled, channel_facebook_page_enabled, allow_post_without_colors, vin_reel_before_post, billing_status, trial_model, trial_ends_at, plan_tier, trial_started_at, free_ends_at")
            .eq("user_id", uid)
            .limit(1)
            .execute()
        )
        rows = res.data or []
        if not rows:
            return 0
        s = rows[0]
        # FREE TIER (2026-12-21): a free account's automation is
        # OFF — nothing auto-posts, ever. The one demo post is
        # queued by the app itself, never by this pass.
        _free_state, _free_ends = _free_state_scraper(s)
        if _free_state is not None:
            print(f"[*] Auto-post for user {uid[:8]}: free plan — nothing queues.")
            return 0
        if s.get("auto_post_enabled") is not True:
            return 0
        try:
            min_photos = max(1, int(s.get("auto_post_min_photos") or 1))
        except Exception:
            min_photos = 1
        # COLOR WAIVER (Matthew, 2026-11-05): an account whose feed
        # publishes no colors at all (DealerCenter DWS serves "-") can
        # opt in to posting without them — Facebook does not require
        # colors, the both-colors rule is ours. The flag waives ONLY
        # the color leg below; every other leg is untouched, and an
        # absent/false flag keeps filtering byte-identical to before.
        allow_no_colors = s.get("allow_post_without_colors") is True
        # VIN REELS PHASE 2 (Matthew, 2026-11-05): with "make a
        # video before posting" on, the MARKETPLACE row for a car
        # queues HELD (awaiting_reel) behind a poster reel job and
        # the helper cannot claim it until the VIN Reels worker
        # releases the hold — reel ready, reel failed, or hold
        # stale (the failure policy: posts never starve behind a
        # video). An absent/false flag changes nothing, anywhere.
        reel_before_post = s.get("vin_reel_before_post") is True
        # VIN REELS TIER GATE (Matthew, 2026-12-21): Self Post gets
        # no videos — with the gate closed the flag reads as off for
        # this pass, so no marketplace row below is held awaiting a
        # reel and _queue_reel_jobs never runs for the account. A
        # stale vin_reel_before_post left on file by a trial phase
        # or a downgrade cannot resurrect renders.
        if reel_before_post and not _reels_allowed_scraper(uid, s):
            reel_before_post = False
        # USER VEHICLE VIDEOS (Matthew, 2026-11-20): a car with a
        # READY user-recorded video already has the video this flag
        # waits for — its marketplace row below is NOT held for a
        # render and no reel job is queued for it (the helper
        # attaches the user's video at claim time). Fail-open: a
        # failed read leaves the set empty and every hold behaves
        # exactly as before this feature existed.
        user_video_vins = set()
        if reel_before_post:
            try:
                _uv_rows = (
                    db.table("user_vehicle_videos")
                    .select("vin")
                    .eq("user_id", uid)
                    .eq("status", "ready")
                    .execute()
                ).data or []
                user_video_vins = {r.get("vin") for r in _uv_rows if r.get("vin")}
            except Exception:
                user_video_vins = set()
        conditions = s.get("auto_post_conditions")
        if not isinstance(conditions, list):
            conditions = []
        allowed_locations = _auto_post_allowed_locations(s)
        # Compare locations case/whitespace-insensitively on BOTH sides:
        # a stored display name or a scraped lot name drifting by a
        # trailing space or capital would otherwise fail the whole
        # filter closed, silently, for every car at that lot.
        allowed_norm = None
        if allowed_locations is not None:
            allowed_norm = {str(n).strip().lower() for n in allowed_locations}
        try:
            limit = int(s.get("daily_post_limit"))
        except Exception:
            limit = 10
        unlimited = limit >= 999

        # Today's usage, mirroring the app's getDailyPostUsage: today's
        # marketplace queue rows that did not fail, plus cars posted
        # today that are not already counted. (UTC day boundary; the
        # app/extension count from local midnight — a pacing cap does
        # not need to agree to the minute.)
        start_iso = datetime.now(timezone.utc).replace(
            hour=0, minute=0, second=0, microsecond=0
        ).isoformat()
        used = 0
        counted_vins = set()
        q = (
            db.table("auto_posting_queue")
            .select("vin, status")
            .eq("user_id", uid)
            .eq("target_channel", "marketplace")
            .gte("created_at", start_iso)
            .execute()
        ).data or []
        for r in q:
            if r.get("status") != "failed":
                used += 1
                if r.get("vin"):
                    counted_vins.add(r["vin"])
        p = (
            db.table("scraped_inventory")
            .select("vin")
            .eq("user_id", uid)
            .gte("marketplace_posted_at", start_iso)
            .execute()
        ).data or []
        for r in p:
            if r.get("vin") and r["vin"] not in counted_vins:
                used += 1
        allowance = None if unlimited else max(0, limit - used)
        if allowance is not None and allowance <= 0:
            print(f"[*] Auto-post for user {uid[:8]}: daily limit already reached ({used}/{limit}).")
            return 0

        # USAGE TRIAL AUTO BUCKET (2026-11-14, staged): a
        # usage-model trial's free AUTO posts are finite (5 total,
        # not per day). The bucket = helper-confirmed auto
        # successes (trial_usage.auto_used, maintained by the DB
        # counting trigger — failed posts never land there) plus
        # this account's live auto post rows. A spent bucket stops
        # auto-posting ONLY: the manual bucket, shares, deletes and
        # price updates are untouched, and an elapsed trial window
        # stops the pass outright (at lock, nothing sends). Any
        # read error fails open to the pre-model behavior.
        if s.get("billing_status") == "trialing" and s.get("trial_model") == TRIAL_USAGE_MODEL:
            try:
                _ends = _parse_job_ts(s.get("trial_ends_at"))
                if _ends is not None and datetime.now(timezone.utc) >= _ends:
                    print(f"[*] Auto-post for user {uid[:8]}: usage trial window elapsed — nothing queues.")
                    return 0
                _trows = (
                    db.table("trial_usage")
                    .select("auto_used")
                    .eq("user_id", uid)
                    .limit(1)
                    .execute()
                ).data or []
                _auto_used = int((_trows[0] or {}).get("auto_used") or 0) if _trows else 0
                _live_rows = (
                    db.table("auto_posting_queue")
                    .select("action, post_origin")
                    .eq("user_id", uid)
                    .in_("status", ["pending", "processing"])
                    .execute()
                ).data or []
                _live_auto = sum(
                    1 for r in _live_rows
                    if r.get("post_origin") == "auto"
                    and r.get("action") in (None, "post")
                )
                _bucket_left = max(0, TRIAL_USAGE_AUTO_LIMIT - _auto_used - _live_auto)
                if _bucket_left <= 0:
                    print(f"[*] Auto-post for user {uid[:8]}: usage trial auto bucket spent ({_auto_used} confirmed + {_live_auto} live).")
                    return 0
                allowance = _bucket_left if allowance is None else min(allowance, _bucket_left)
            except Exception as e:
                print(f"[!] Usage-trial auto bucket check failed for user {uid[:8]} (non-fatal): {e}")

        # A VIN already holding a live post job never gets a second.
        # Paginated like the candidate scan below: past 1,000 live
        # rows the silent PostgREST cap would hide older live jobs
        # and the pass could double-queue their cars.
        live = []
        _loff = 0
        while True:
            _lpage = (
                db.table("auto_posting_queue")
                .select("vin, target_channel")
                .eq("user_id", uid)
                .in_("status", ["pending", "processing"])
                .order("vin")
                .order("target_channel")
                .range(_loff, _loff + 999)
                .execute()
            ).data or []
            live.extend(_lpage)
            if len(_lpage) < 1000:
                break
            _loff += 1000
        live_keys = {
            (r.get("vin"), r.get("target_channel") or "marketplace")
            for r in live if r.get("vin")
        }

        # NOTE (2026-10-25, post-mortem): the first two live runs of
        # this pass queued NOTHING while 60 cars matched every filter.
        # Root cause: PostgREST silently caps a response at 1,000
        # rows, so a single .limit(4000) query only ever saw the
        # NEWEST 1,000 unposted cars — and every qualifying car is
        # older backlog beyond that window (verified: 0 of the 60
        # matches fall inside it). The pass therefore PAGINATES with
        # .range() — the same pattern the stale pass uses — until a
        # short page comes back, and orders by vin as a tiebreaker so
        # pages can't shuffle tied first_seen rows across boundaries.
        inv = []
        _page_size = 1000
        _offset = 0
        while True:
            _page = (
                db.table("scraped_inventory")
                .select("vin, year, make, model, price, condition, color, interior_color, status, location_name, stock_number, image_url, photos, custom_photo_urls, first_seen, is_manual")
                .eq("user_id", uid)
                .eq("is_active", True)
                .is_("marketplace_posted_at", "null")
                .order("first_seen", desc=True)
                .order("vin")
                .range(_offset, _offset + _page_size - 1)
                .execute()
            ).data or []
            inv.extend(_page)
            if len(_page) < _page_size:
                break
            _offset += _page_size
        print(
            f"[*] Auto-post for user {uid[:8]}: filter locations="
            f"{'all' if allowed_locations is None else sorted(allowed_locations)}, "
            f"conditions={conditions or 'all'}, photos>={min_photos}, "
            f"colors={'waived' if allow_no_colors else 'required'}, "
            f"allowance={allowance if allowance is not None else 'unlimited'}, "
            f"unposted active cars in inventory={len(inv)}."
        )

        # DEALERSHIP DUPLICATE GUARD: VINs a teammate already posted
        # (or is about to post) are off-limits to this pass while the
        # dealership's guard is on. Computed once, at pass time, so a
        # leader's toggle flip applies to the very next run. Solo
        # users get an empty set — see _teammate_blocked_vins.
        blocked_vins = _teammate_blocked_vins(uid) if inv else set()
        guard_skipped = 0
        manual_skipped = 0

        channels = ["marketplace"]
        if s.get("channel_instagram_enabled") is True:
            channels.append("instagram")
        if s.get("channel_tiktok_enabled") is True:
            channels.append("tiktok")
        if s.get("channel_facebook_page_enabled") is True:
            channels.append("facebook_page")

        def _missing_color(v):
            t = str(v or "").strip().lower()
            return not t or t == "standard"

        queue_rows = []
        reel_hold_vins = []
        cars_queued = 0
        for car in inv:
            if allowance is not None and cars_queued >= allowance:
                break
            if car.get("is_manual"):
                # MANUAL CARS (2026-12-01): hand-added cars are
                # never auto-queued and never held for a rendered
                # reel — the rep posts them by hand (Post Now /
                # Post Selected on the car's card).
                manual_skipped += 1
                continue
            if (car.get("status") or "").strip().lower() == "sold":
                continue
            if allowed_norm is not None and (car.get("location_name") or "").strip().lower() not in allowed_norm:
                continue
            if not _condition_matches(car.get("condition") or "", conditions):
                continue
            try:
                price_ok = bool(car.get("price")) and float(car["price"]) > 0
            except Exception:
                price_ok = False
            if not price_ok:
                continue
            if not allow_no_colors and (
                _missing_color(car.get("color")) or _missing_color(car.get("interior_color"))
            ):
                continue
            if _usable_photo_count(car) < min_photos:
                continue
            vin = car.get("vin")
            if not vin:
                continue
            if only_vins is not None and vin not in only_vins:
                continue
            if vin in blocked_vins:
                guard_skipped += 1
                continue
            new_rows = []
            for ch in channels:
                if (vin, ch) in live_keys:
                    continue
                new_rows.append({
                    "user_id": uid,
                    "vin": vin,
                    "target_channel": ch,
                    "status": "pending",
                    "year": car.get("year"),
                    "make": car.get("make"),
                    "model": car.get("model"),
                    "stock_num": car.get("stock_number"),
                    "price": car.get("price"),
                    # EVERY row carries awaiting_reel explicitly:
                    # PostgREST fills a key that is present on only
                    # SOME rows of a bulk insert with an explicit
                    # null on the rest, and awaiting_reel is NOT
                    # NULL — one held marketplace row used to poison
                    # its whole chunk (23502, nothing queued). The
                    # reel-hold block below flips this to True on
                    # the marketplace row it holds.
                    "awaiting_reel": False,
                })
                live_keys.add((vin, ch))
            if new_rows:
                if reel_before_post and vin not in user_video_vins:
                    for _r in new_rows:
                        if _r.get("target_channel") == "marketplace":
                            _r["awaiting_reel"] = True
                            _r["reel_requested_at"] = datetime.now(timezone.utc).isoformat()
                            reel_hold_vins.append((vin, car.get("stock_number")))
                            break
                queue_rows.extend(new_rows)
                cars_queued += 1
        if manual_skipped:
            print(
                f"[*] Auto-post for user {uid[:8]}: skipped "
                f"{manual_skipped} manual car(s) (hand-added; "
                "never auto-queued)."
            )
        if guard_skipped:
            print(
                f"[*] Auto-post for user {uid[:8]}: dealership guard "
                f"skipped {guard_skipped} car(s) a teammate already "
                f"posted or has queued."
            )
        if not queue_rows:
            print(f"[*] Auto-post for user {uid[:8]}: no unposted cars match the filter right now.")
            return 0
        # Insert in chunks: one giant all-or-nothing request for an
        # unlimited user could fail on payload size and queue nothing
        # at all. A failed chunk still surfaces via the outer warning;
        # chunks already inserted are protected from re-queueing next
        # run by the live-job guard above.
        for _ci in range(0, len(queue_rows), 200):
            db.table("auto_posting_queue").insert(queue_rows[_ci:_ci + 200]).execute()
        if reel_before_post and reel_hold_vins:
            _queue_reel_jobs(uid, reel_hold_vins)
        print(
            f"[✓] Auto-post for user {uid[:8]}: queued {cars_queued} car(s) "
            f"across {len(channels)} channel(s) "
            f"(locations={'all' if allowed_locations is None else len(allowed_locations)}, "
            f"conditions={conditions or 'all'}, photos>={min_photos}, "
            f"used today {used}/{'unlimited' if unlimited else limit})."
        )
        return cars_queued
    except Exception as e:
        print(f"[!] Auto-post pass warning for user {uid[:8]} (non-fatal): {e}")
        return 0


# =============================================================================
# ===================== SYNC SUMMARIES (PRODUCTION) START =====================
# =============================================================================
# Per-user run tallies for the app's sync-summary card/popup — the
# production counterpart of the shadow tally in scraper_next.py. After
# a user's run, one row lands in sync_summaries (source "production"):
# how many vehicles the run checked, how many were new, how many
# changed, how many exited, and how many post/delete jobs it queued.
#
# Every count comes from this run's own data flow — never estimated:
#   vehicles_checked  distinct VINs the crawl saw for the user.
#   new_added/updated the exact rows handed to push_batch_to_supabase,
#     compared against a snapshot of the user's stored inventory taken
#     BEFORE this user's crawl wrote anything. (The shadow compares
#     against the stored rows at flush time because it never writes;
#     production writes its own inventory, so its baseline must be
#     pre-crawl.) A page batch whose push did not report every unique
#     VIN back is UNVERIFIED: its rows are excluded and new/updated
#     stay NULL rather than risk a fabricated count.
#   exited_removed    mark_stale_inventory's own flagged count,
#     noted at its known-outcome exits (0 when its mass-exit brake
#     fires — nothing was removed). NULL when the stale pass never
#     reached a verdict (capped or errored crawl, or an internal
#     stale-pass error): the count is unknown, not zero.
#   queued_deletes    _queue_exit_listing_removals' own return value,
#     noted at the same points.
#   queued_posts      _auto_post_filtered's own return value, noted
#     where run_scraper already calls it. NULL when the pass never
#     ran for the user (only a clean, full crawl earns it); 0 when it
#     ran and queued none, auto-post off included (the pass itself
#     returns 0 then).
#
# Bookkeeping here is a passenger, never a driver: registration is
# in-memory, the snapshot is read-only, inserts happen once per user
# after the run's real work, and every step is wrapped so a tally
# failure logs a warning and changes nothing else.

_PROD_TALLY = {}  # uid -> accumulator for the current run


def _prod_tally_now_iso():
    return datetime.now(timezone.utc).isoformat()


def _prod_tally_baseline(uid):
    """The user's stored inventory BEFORE this run writes anything,
    paginated past the PostgREST 1,000-row cap (a short read here
    would silently understate "new"). Returns a dict — possibly
    empty, which on a first sync is the honest truth — or None when
    the read failed, in which case the comparison counts stay NULL
    rather than invented."""
    try:
        base = {}
        start = 0
        while True:
            chunk = (
                db.table("scraped_inventory")
                .select("vin, price, status, photos")
                .eq("user_id", uid)
                .range(start, start + 999)
                .execute()
            ).data or []
            for r in chunk:
                if r.get("vin"):
                    base[r["vin"]] = r
            if len(chunk) < 1000:
                return base
            start += 1000
    except Exception as e:
        print(f"[!] Sync summary baseline warning ({uid[:8]}): {e}")
        return None


def _prod_tally_field_changed(written, stored):
    """Same rule as the shadow tally: a field counts as changed only
    when the run produced a value for it and it differs from the
    stored one. A missing value on the run's side preserves the
    stored one in the writer, so it is never evidence of change."""
    if written.get("price") is not None and written["price"] != stored.get("price"):
        return True
    if written.get("status") is not None and written["status"] != stored.get("status"):
        return True
    w_photos = written.get("photos") or []
    if w_photos and w_photos != (stored.get("photos") or []):
        return True
    return False


def _prod_tally_start_user(uid):
    """Open the tally accumulator for a user whose crawl is about to
    start. The baseline snapshot MUST be taken before the crawl's
    first push for this user. Fail-open: any surprise still leaves an
    accumulator (with a None baseline) so the run's other counts can
    still be reported."""
    try:
        _PROD_TALLY[uid] = {
            "started_at": _prod_tally_now_iso(),
            "finished_at": None,
            "baseline": _prod_tally_baseline(uid),
            "written": {},
            "write_unverified": False,
            "vehicles_checked": None,
            "exited_removed": None,
            "queued_deletes": None,
            "queued_posts": None,
            "error_reason": None,
            "stale_brake_fired": False,
        }
    except Exception:
        pass


def _prod_tally_register_push(uid, cars, saved):
    """Record one page batch exactly as handed to
    push_batch_to_supabase — but only when the push reported every
    unique VIN in the batch back (saved == unique count). Anything
    less means part of the batch's fate is unknown: mark the user's
    comparison counts unverified instead of guessing which rows
    landed."""
    try:
        acc = _PROD_TALLY.get(uid)
        if acc is None:
            return
        unique = {c["vin"]: c for c in cars or [] if c.get("vin")}
        if saved != len(unique):
            acc["write_unverified"] = True
            return
        for vin, r in unique.items():
            acc["written"][vin] = {
                "price": r.get("price"),
                "status": r.get("status"),
                "photos": list(r.get("photos") or []),
            }
    except Exception:
        pass


def _prod_tally_note_exits(uid, flagged, deletes):
    """Called by mark_stale_inventory at its known-outcome exits
    only — its internal-error path deliberately never calls this, so
    an errored stale pass leaves the counts NULL (unknown)."""
    try:
        acc = _PROD_TALLY.get(uid)
        if acc is not None:
            acc["exited_removed"] = flagged
            acc["queued_deletes"] = deletes
    except Exception:
        pass


def _prod_tally_note_error(uid, reason):
    """Record the run's first hard error (machine-readable, e.g.
    'feed_http_403') so the summary row can say FAILED + why instead
    of a silent 'completed, 0 cars' (hands-free audit #6/#22,
    2026-11-12). First error wins — it is the root cause."""
    try:
        acc = _PROD_TALLY.get(uid)
        if acc is not None and not acc.get("error_reason"):
            acc["error_reason"] = reason
    except Exception:
        pass


def _prod_tally_note_brake(uid):
    """Flag that the mass-exit brake fired for this user, so the app
    can say so plainly (audit #15 alert half). The brake's threshold
    and action are untouched — this only reports it."""
    try:
        acc = _PROD_TALLY.get(uid)
        if acc is not None:
            acc["stale_brake_fired"] = True
    except Exception:
        pass


def _prod_tally_note_posts(uid, queued):
    try:
        acc = _PROD_TALLY.get(uid)
        if acc is not None:
            acc["queued_posts"] = queued
    except Exception:
        pass


def _prod_tally_finish_user(uid, seen_count):
    try:
        acc = _PROD_TALLY.get(uid)
        if acc is not None:
            acc["vehicles_checked"] = seen_count
            acc["finished_at"] = _prod_tally_now_iso()
    except Exception:
        pass


def _prod_tally_restamp_finished(uid):
    """The auto-post pass is part of the user's run: once it has run
    for a user, their finish time moves to include it."""
    try:
        acc = _PROD_TALLY.get(uid)
        if acc is not None:
            acc["finished_at"] = _prod_tally_now_iso()
    except Exception:
        pass


def _prod_tally_compute_row(uid, acc):
    new_added = updated = None
    base = acc.get("baseline")
    if base is not None and not acc.get("write_unverified"):
        written = acc.get("written") or {}
        new_added = sum(1 for vin in written if vin not in base)
        updated = sum(
            1 for vin, w in written.items()
            if vin in base and _prod_tally_field_changed(w, base[vin])
        )
    return {
        "user_id": uid,
        "run_started_at": acc.get("started_at"),
        "run_finished_at": acc.get("finished_at"),
        "vehicles_checked": acc.get("vehicles_checked"),
        "new_added": new_added,
        "updated": updated,
        "exited_removed": acc.get("exited_removed"),
        "queued_posts": acc.get("queued_posts"),
        "queued_deletes": acc.get("queued_deletes"),
        "source": "production",
        "status": "failed" if acc.get("error_reason") else "completed",
        "error_reason": acc.get("error_reason"),
        "stale_brake_fired": bool(acc.get("stale_brake_fired")),
    }


def _flush_prod_sync_summaries():
    """Insert one sync_summaries row per user who ran. Fully
    fail-open: any failure becomes a printed warning, never an
    exception, and each user is isolated from the others."""
    try:
        accs = dict(_PROD_TALLY)
        _PROD_TALLY.clear()
        finished = _prod_tally_now_iso()
        for uid, acc in accs.items():
            try:
                if acc.get("finished_at") is None:
                    acc["finished_at"] = finished
                row = _prod_tally_compute_row(uid, acc)
                try:
                    db.table("sync_summaries").insert(row).execute()
                except Exception:
                    # Self-heal for a deploy that predates the
                    # additive surfacing columns: retry once without
                    # the new keys so the counts still land.
                    try:
                        legacy = {
                            k: v for k, v in row.items()
                            if k not in ("status", "error_reason", "stale_brake_fired")
                        }
                        db.table("sync_summaries").insert(legacy).execute()
                    except Exception as e:
                        print(f"[!] Sync summary insert warning ({uid[:8]}): {e}")
            except Exception as e:
                print(f"[!] Sync summary tally warning ({uid[:8]}): {e}")
    except Exception as e:
        print(f"[!] Sync summary flush warning: {e}")

# =============================================================================
# ====================== SYNC SUMMARIES (PRODUCTION) END ======================
# =============================================================================


# =============================================================================
# ======================== SCOPED SYNC (2026-11-03) ===========================
# =============================================================================
# An app-requested job may carry sync_scope: a list of the user's own
# settings keys (used_url / certified_url / new_url). A scoped run
# crawls ONLY those feeds, stamps every record it writes with
# source_key = the feed's key, and fences its stale pass to rows whose
# source_key is in scope. Rows with source_key NULL (never stamped —
# every row written before this feature) are treated as OUT of scope:
# a scoped run can never exit a car whose source is unknown. Scheduled
# runs (no job row) are always full scope. See
# scoped-sync-spec-2026-11-03.md.

def _scope_filter_rows(rows, scope_keys):
    """The rows a scoped stale pass may consider: only rows stamped
    with one of the crawled scope keys. Pure; scope_keys None = no
    filtering (full-scope run)."""
    if scope_keys is None:
        return rows
    return [r for r in rows if r.get("source_key") in scope_keys]


def _refresh_car_from_row(row):
    """The starting record for a single-car refresh: the stored row's
    identity + last-known values, with mileage pre-cleared so the
    car's own detail page refills it (the caller restores the stored
    figure if the page yields none). source_key is carried only when
    the row already has one — a refresh never changes provenance.
    Pure."""
    car = {
        "user_id": row.get("user_id"),
        "vin": row.get("vin"),
        "year": row.get("year"),
        "make": row.get("make"),
        "model": row.get("model"),
        "stock_number": row.get("stock_number"),
        "condition": row.get("condition"),
        "location_name": row.get("location_name"),
        "detail_url": row.get("detail_url") or row.get("listing_url"),
        "image_url": row.get("image_url"),
        "photos": list(row.get("photos") or []),
        "price": row.get("price"),
        "price_status": row.get("price_status"),
        "color": row.get("color"),
        "interior_color": row.get("interior_color"),
        "body_type": row.get("body_type"),
        "mileage": None,
    }
    if row.get("source_key"):
        car["source_key"] = row["source_key"]
    return car


async def _sync_single_vin(context, uid: str, vin: str) -> int:
    """Refresh ONE car from its own detail page (scoped-sync phase 2,
    Matthew, 2026-11-03). Reuses the crawl's own VDP enrichment, so a
    refreshed car is byte-for-byte the product of the same code that
    syncs it in a full crawl. Fences: NO stale pass (one car says
    nothing about the rest of the lot); a dead detail page leaves the
    stored row completely untouched; is_active/status are never
    written, so a refresh can neither exit nor resurrect a car.
    Returns the number of records saved (0 or 1). Never raises."""
    try:
        rows = (
            db.table("scraped_inventory")
            .select("*")
            .eq("user_id", uid)
            .eq("vin", vin)
            .execute()
        ).data or []
        if not rows and vin.upper() != vin:
            rows = (
                db.table("scraped_inventory")
                .select("*")
                .eq("user_id", uid)
                .eq("vin", vin.upper())
                .execute()
            ).data or []
        if not rows:
            print(f"[!] Single-car refresh: VIN {vin} is not in this user's inventory.")
            return 0
        row = rows[0]
        detail_url = row.get("detail_url") or row.get("listing_url")
        if not detail_url:
            print(f"[!] Single-car refresh: {vin} has no detail URL on file.")
            return 0
        # Pre-check the page is alive BEFORE touching anything: a
        # failed fetch must never degrade stored data (the enrichment
        # would otherwise fall back to a single SRP photo).
        try:
            resp = await context.request.get(detail_url, timeout=20000)
            if resp.status != 200:
                print(
                    f"[!] Single-car refresh: detail page for {vin} "
                    f"returned {resp.status}; stored data untouched."
                )
                return 0
            if not await resp.text():
                print(f"[!] Single-car refresh: detail page for {vin} was empty; stored data untouched.")
                return 0
        except Exception as e:
            print(f"[!] Single-car refresh: detail fetch failed for {vin} ({e}); stored data untouched.")
            return 0
        car = _refresh_car_from_row(row)
        stored_mileage = row.get("mileage")
        await enrich_cars_with_vdp(context, [car])
        if car.get("mileage") is None and stored_mileage is not None:
            car["mileage"] = stored_mileage
        saved = push_batch_to_supabase([car])
        _prod_tally_register_push(uid, [car], saved)
        print(
            f"[✓] Single-car refresh for user {uid[:8]}: {vin} "
            f"{'updated' if saved else 'push failed'}."
        )
        return saved
    except Exception as e:
        print(f"[!] Single-car refresh warning (non-fatal): {e}")
        return 0


def mark_stale_inventory(uid: str, seen_vins: set, scope_keys=None) -> int:
    """Flag inventory that a fully successful crawl did not see.

    Uses only fields the scraper already writes (is_active, status):
    stale rows get is_active=False and their status is left untouched
    (a car that left the feed is not necessarily "Sold"). If the same VIN
    reappears in a later crawl, the normal upsert reactivates it
    (is_active=True, status="Available").

    Returns the number of rows flagged. Any database error (for example if
    is_active somehow does not exist in this project's schema) is logged
    and swallowed so a stale-pass failure can never break the scrape.
    """
    if not uid or not seen_vins:
        return 0
    try:
        active_rows = []
        page_size = 1000
        offset = 0
        while True:
            res = (
                db.table("scraped_inventory")
                .select("vin, marketplace_posted_at, marketplace_posted_price, year, make, model, price, stock_number, source_key, is_manual")
                .eq("user_id", uid)
                .eq("is_active", True)
                .order("vin")
                .range(offset, offset + page_size - 1)
                .execute()
            )
            rows = res.data or []
            active_rows.extend(r for r in rows if r.get("vin"))
            if len(rows) < page_size:
                break
            offset += page_size

        if scope_keys is not None:
            _before = len(active_rows)
            active_rows = _scope_filter_rows(active_rows, scope_keys)
            print(
                f"[*] Stale pass for user {uid[:8]} is SCOPED to "
                f"{sorted(scope_keys)}: {len(active_rows)} of {_before} "
                "active rows in scope."
            )
        active_vins = [r["vin"] for r in active_rows]
        # MANUAL CARS (2026-12-01): a hand-added car (is_manual) is
        # not on the dealer feed by definition — it is never
        # "unseen", so a sync can never exit it, queue its listing
        # for removal, or cancel its pending rows through this pass
        # (the exit-removal and sold-guard calls below both key off
        # this same stale list).
        manual_vins = {r["vin"] for r in active_rows if r.get("is_manual")}
        stale = [v for v in active_vins if v not in seen_vins and v not in manual_vins]
        if not stale:
            _prod_tally_note_exits(uid, 0, 0)
            return 0

        # MASS-EXIT SAFETY BRAKE: past the threshold we mark NOTHING
        # and queue NOTHING — a broken feed must never mass-delete
        # live listings.
        if len(active_vins) >= 20 and len(stale) > STALE_MAX_FRACTION * len(active_vins):
            print(
                f"[!] Stale pass skipped for user {uid[:8]}: {len(stale)} of "
                f"{len(active_vins)} active units unseen (> {int(STALE_MAX_FRACTION * 100)}%). "
                "Feed may have changed; refusing to mass-deactivate."
            )
            _prod_tally_note_brake(uid)
            _prod_tally_note_exits(uid, 0, 0)
            return 0

        flagged = 0
        for i in range(0, len(stale), 200):
            chunk = stale[i:i + 200]
            db.table("scraped_inventory").update(
                {"is_active": False}
            ).eq("user_id", uid).in_("vin", chunk).execute()
            flagged += len(chunk)
        print(f"[✓] Stale pass for user {uid[:8]}: flagged {flagged} unseen unit(s) inactive.")

        # Auto-delete on exit: the cars that just left AND still have
        # a live listing get one delete job each (deduped + capped
        # inside the helper).
        stale_set = set(stale)
        posted_exits = [
            r for r in active_rows
            if r["vin"] in stale_set and r.get("marketplace_posted_at")
        ]
        _deletes_queued = 0
        if posted_exits:
            _deletes_queued = _queue_exit_listing_removals(uid, posted_exits)
        # Sold-guard (Matthew, 2026-11-30): the cars that just
        # exited must never be posted or price-edited later —
        # cancel their still-pending post / update_price /
        # verify_listing queue rows now. The delete rows queued
        # above (for cars with a live listing) are then the only
        # thing left to run.
        _cancel_pending_queue_rows_for_exits(uid, stale)
        _prod_tally_note_exits(uid, flagged, _deletes_queued)
        return flagged
    except Exception as e:
        print(f"[!] Stale pass warning (non-fatal): {e}")
        return 0
# ==============================================================================
# ====================== SYNC CADENCE GUARD START ==============================
# ==============================================================================
# Per-plan inventory sync cadence (Matthew, 2026-10-26): ONE
# user-requested sync per window — trial 24h, Post 18h, Automate 12h,
# Group 6h (any Group account; dealership-covered members resolve to
# their dealership's FLAVOR cadence — Group flavor and dealership
# trials at 6h, Post flavor at 18h, mirroring the app). The app gates
# the Sync button with the same numbers (SYNC_COOLDOWN_HOURS in
# index.html — keep the two maps in step); this guard is the backstop
# for scrape_jobs rows inserted any other way. It applies ONLY to
# user-requested jobs: a run serving a pending non-test job. Scheduled
# runs carry no job row and are never guarded, and 'test' jobs (the
# onboarding preview) are never blocked and never set the clock.
# 'anchor' jobs (2026-11-25, the preferred-sync-time daily anchor)
# are system syncs, not user-requested ones: never blocked and never
# on the clock either. The
# initial scrape when opening a new account never counts. Owners are
# exempt (mirrors OWNER_USER_IDS in the app). Fail-open throughout: a
# missing settings row, an unreadable timestamp, or any lookup error
# lets the crawl proceed; the guard bites only when a settings row
# clearly resolves a tier and the window clearly has not elapsed.
#
# STAGED-TRIAL PHASES + DEFER-DON'T-FAIL (2026-11-12, hands-free
# audit #7): the app resolves a STAGED trial (stored window <= 4 days
# + 1h) as Self Post for its first 48 hours and as Automate after —
# sync cadence phase 1 = Post 18h, phase 2 = Group 6h, legacy trials
# keep 24h (see trialPhaseState + syncCooldownState in index.html).
# The guard below mirrors that derivation exactly (same constants,
# same fallback to "legacy" on missing/unreadable stamps, same
# resolution order: owner -> trial -> covered -> tier; a trialing
# account whose trial has ENDED resolves to the app's "gate" mode,
# which carries no cadence at all). And a job that lands inside its
# window is no longer FAILED: it stays 'pending', stamped with
# not_before (the unlock instant), block_reason (the same reason
# string) and deferred_at, and the caller skips the crawl. The
# dispatcher picks the job up once the window opens — a later
# USER_ID run adopts it (adoption skips not-yet-due deferred rows),
# and the nightly all-users sweep completes a due deferred job for
# any user it actually crawls. The window itself never shrinks: a
# deferred job can only run at or after the exact unlock instant
# the old fail path computed.
SYNC_COOLDOWN_HOURS = {"trial": 24, "post": 18, "automate": 12, "group": 6, "free": 24}
OWNER_USER_IDS = {
    "40a95557-504a-460f-a891-462bb2b4f25c",  # Matthew
    "9cdba37e-ac31-464d-92b9-0745772fbf00",  # Jourdan
}


def _resolve_tier_scraper(raw):
    # Mirror of the app's resolveTier(): real tiers pass through, no
    # value means a brand-new 'post', and any legacy value ('trial',
    # 'free', ...) resolves to 'automate' so nobody loses access.
    if raw in ("post", "automate", "group"):
        return raw
    if raw is None or raw == "":
        return "post"
    return "automate"


def _parse_job_ts(value):
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


TRIAL_PHASE2_AFTER = timedelta(hours=48)
TRIAL_STAGED_WINDOW_MAX = timedelta(days=4, hours=1)

# USAGE TRIAL (2026-11-14, staged): the new trial model marker and
# its free auto-post bucket, mirrored from the app
# (TRIAL_USAGE_MODEL / TRIAL_USAGE_AUTO_LIMIT).
TRIAL_USAGE_MODEL = "usage5"
TRIAL_USAGE_AUTO_LIMIT = 5


def _trial_phase_scraper(started_iso, ends_iso, now):
    """Mirror of the app's trialPhaseState(): 1 during the first
    48 hours of a STAGED trial (stored window <= 4 days + 1h),
    2 after, and "legacy" for a longer stored window or any
    missing/unreadable stamp — the pre-staged behavior, never a
    phase. Pure."""
    started = _parse_job_ts(started_iso)
    ends = _parse_job_ts(ends_iso)
    if started is None or ends is None or now is None:
        return "legacy"
    if ends - started > TRIAL_STAGED_WINDOW_MAX:
        return "legacy"
    return 1 if now < started + TRIAL_PHASE2_AFTER else 2


# FREE TIER (Matthew, 2026-12-21): the trial's landing. Mirrors the
# app (the free branches of computeAccessState) and the SQL
# free_tier_state(): an account is "free" inside the 30-day window
# that starts when its trial ends, "expired" past it (inventory
# frozen), and neither when its trial ended before the launch
# instant (those accounts keep the purchase gate — no backfill) or
# it was never a trial. The launch instant is
# 2026-12-21T16:30:00Z (FREE_TIER_LAUNCH_MS in the app).
FREE_TIER_LAUNCH = datetime(2026, 12, 21, 16, 30, tzinfo=timezone.utc)
FREE_TIER_WINDOW = timedelta(days=30)


def _free_state_scraper(settings_row, now=None):
    """(state, free_ends) for an account from its settings row:
    state is "free", "expired", or None. Pure."""
    if not settings_row:
        return None, None
    if now is None:
        now = datetime.now(timezone.utc)
    status = settings_row.get("billing_status")
    if status == "free":
        ends = _parse_job_ts(settings_row.get("free_ends_at"))
        if ends is not None and now < ends:
            return "free", ends
        return "expired", ends
    if status == "trialing":
        ends = _parse_job_ts(settings_row.get("trial_ends_at"))
        if ends is not None and now >= ends and ends >= FREE_TIER_LAUNCH:
            free_ends = ends + FREE_TIER_WINDOW
            if now < free_ends:
                return "free", free_ends
            return "expired", free_ends
    return None, None


def _free_gate_scraper(uid):
    """One settings read for the action passes: (state, demo_stock)
    — state as in _free_state_scraper; demo_stock is the account's
    free-demo car (the ONLY vehicle a free account's automation may
    still touch: price sync + sold-exit removal) or None. Any read
    problem answers (None, None): the passes behave exactly as they
    did before this gate existed rather than starving on a bug."""
    try:
        res = (
            db.table("user_settings")
            .select("billing_status, trial_ends_at, free_ends_at, free_demo_stock_number")
            .eq("user_id", uid)
            .limit(1)
            .execute()
        )
        rows = res.data or []
        if not rows:
            return None, None
        state, _ends = _free_state_scraper(rows[0])
        return state, rows[0].get("free_demo_stock_number")
    except Exception:
        return None, None


def _sync_cooldown_hours(uid, settings_row, covered, now=None):
    """Sync window in hours for this account, or None = no cadence.
    `covered` is the dealership coverage tier from
    _dealership_covered() ('post'/'group') or None. Resolution order
    mirrors the app's syncCooldownState exactly: owner exempt, then
    trial mode (staged phases), then gate (no cadence), then
    dealership coverage, then the account's own tier."""
    if uid in OWNER_USER_IDS:
        return None
    if not settings_row:
        return None  # fail-open: nothing on file to resolve against
    if now is not None:
        # FREE TIER (2026-12-21): inside the window the cadence is
        # the daily rate (the trial's); past it there is none.
        _free_state, _free_ends = _free_state_scraper(settings_row, now)
        if _free_state == "free":
            return SYNC_COOLDOWN_HOURS["free"]
        if _free_state == "expired":
            return None
    if settings_row.get("billing_status") == "trialing":
        # The app's computeAccessState: trial mode exists only while
        # trial_ends_at is set and still ahead; an ended (or
        # stamp-less) trial is the purchase GATE, which carries no
        # cadence (syncCooldownState: mode "gate" -> hours null).
        ends = _parse_job_ts(settings_row.get("trial_ends_at"))
        if ends is None or now is None or now >= ends:
            return None
        if settings_row.get("trial_model") == TRIAL_USAGE_MODEL:
            # USAGE TRIAL (2026-11-14, staged): full Automate from
            # day 1 — the Automate cadence (6h), like app phase
            # "usage". The window check above already returned None
            # for an elapsed trial (the gate carries no cadence).
            return SYNC_COOLDOWN_HOURS["group"]
        phase = _trial_phase_scraper(
            settings_row.get("trial_started_at"),
            settings_row.get("trial_ends_at"),
            now,
        )
        if phase == 1:
            return SYNC_COOLDOWN_HOURS["post"]
        if phase == 2:
            return SYNC_COOLDOWN_HOURS["group"]
        return SYNC_COOLDOWN_HOURS["trial"]
    if covered:
        return SYNC_COOLDOWN_HOURS.get(covered, SYNC_COOLDOWN_HOURS["group"])
    return SYNC_COOLDOWN_HOURS[_resolve_tier_scraper(settings_row.get("plan_tier"))]


def _sync_cadence_block(uid, job, settings_row, covered, prior_jobs, now):
    """Cadence verdict for this job: None when it may run now, else
    {"reason": str, "unlock": datetime, "hours": number} — the job
    is inside its window and must wait until `unlock`. Pure: same
    inputs as _sync_cadence_block_reason."""
    reason = _sync_cadence_block_reason(uid, job, settings_row, covered, prior_jobs, now)
    if not reason:
        return None
    hours = _sync_cooldown_hours(uid, settings_row, covered, now)
    priors = [
        j for j in (prior_jobs or [])
        if j.get("id") != job.get("id")
        and j.get("sync_mode") not in ("test", "postpass", "anchor")
    ]
    unlock = None
    if priors:
        latest = max(priors, key=lambda j: j.get("started_at") or "")
        started = _parse_job_ts(latest.get("started_at"))
        if started is not None and hours is not None:
            unlock = started + timedelta(hours=hours)
    return {"reason": reason, "unlock": unlock, "hours": hours}


def _sync_cadence_block_reason(uid, job, settings_row, covered, prior_jobs, now):
    """Reason string if this job must be cadence-refused, else None.
    Pure: prior_jobs is the account's scrape_jobs history; the current
    job (matched by id) and every 'test' row are excluded from the
    clock — the clock is the most recent prior NON-TEST job."""
    if not job:
        return None
    if job.get("sync_mode") in ("test", "postpass", "anchor"):
        # 'postpass' rows crawl nothing (they only ask the auto-post
        # pass to consider a helper sync's seen set) — exempt, and
        # excluded from the clock itself in the priors filter below.
        # 'anchor' rows (2026-11-25) are the preferred-sync-time daily
        # anchor: a system sync the box scheduler queues at the
        # user's chosen time, guaranteed — the plan cadence must
        # never defer it, and it never sets the clock for manual
        # syncs (the app's cooldown read excludes it the same way).
        return None
    if job.get("force_override"):
        # Owner-panel force scrape with the cadence override set
        # (owner-grant force_scrape {override:true} stamps the row):
        # the owner's explicit call beats the plan window.
        return None
    hours = _sync_cooldown_hours(uid, settings_row, covered, now)
    if hours is None:
        return None
    priors = [
        j for j in (prior_jobs or [])
        if j.get("id") != job.get("id")
        and j.get("sync_mode") not in ("test", "postpass", "anchor")
    ]
    if not priors:
        return None  # first real sync — the initial scrape never counts
    latest = max(priors, key=lambda j: j.get("started_at") or "")
    started = _parse_job_ts(latest.get("started_at"))
    if started is None:
        return None  # fail-open on an unreadable clock
    unlock = started + timedelta(hours=hours)
    if now < unlock:
        return (
            f"last non-test sync started {latest.get('started_at')} is inside "
            f"this plan's {hours}h sync window (next sync at {unlock.isoformat()})"
        )
    return None


def _dealership_covered(uid):
    """Best-effort: the coverage TIER ('post'/'group') when this user
    is a covered dealership MEMBER, else None (Phase 2). Coverage
    mirrors the app exactly: an ACTIVE dealership covers at its
    bought flavor (no flavor on file -> 'group'); a dealership still
    inside its trial window covers at 'group' — except a STAGED
    trial's first 48 hours, which cover at 'post' (app parity,
    2026-11-12); anything else covers nobody. The dealership LEADER (role 'admin') is NEVER
    covered — that account is manage-only (Matthew, 2026-10-26), so
    only role 'member' rows count. Any read problem answers None and
    the normal billing resolution decides instead."""
    try:
        rows = (
            db.table("dealership_account_members")
            .select("dealership_id, role")
            .eq("user_id", uid)
            .execute()
        ).data or []
        for r in rows:
            if r.get("role") != "member":
                continue
            d = (
                db.table("dealership_accounts")
                .select("status, plan_flavor, trial_ends_at, created_at")
                .eq("id", r.get("dealership_id"))
                .execute()
            ).data or []
            if not d:
                continue
            status = d[0].get("status")
            if status == "active":
                return d[0].get("plan_flavor") or "group"
            if status == "trial":
                ends = _parse_job_ts(d[0].get("trial_ends_at"))
                now = datetime.now(timezone.utc)
                if ends is not None and now < ends:
                    # Staged dealership trial (app parity, 2026-11-12):
                    # phase 1 covers members at the Post flavor, phase
                    # 2 and legacy windows at Group — the app's
                    # dealershipTrialPhase anchors on created_at.
                    phase = _trial_phase_scraper(
                        d[0].get("created_at"), d[0].get("trial_ends_at"), now
                    )
                    return "post" if phase == 1 else "group"
    except Exception:
        pass
    return None


def _apply_sync_cadence_guard(uid, job, settings_row):
    """Backstop enforcement for one user-requested job. Returns True
    when the job must not run now: it is DEFERRED (2026-11-12) — left
    'pending' and stamped with not_before / block_reason /
    deferred_at — and the caller must skip the crawl. The job is
    never marked failed for cadence again."""
    if job.get("sync_mode") == "test":
        return False
    if job.get("sync_mode") == "postpass":
        # Postpass jobs crawl nothing — they only run the auto-post
        # pass over a helper sync's seen set. Cadence-exempt like
        # test rows (and _sync_cadence_block_reason returns None for
        # them regardless); they also never set the clock.
        return False
    # Single-car refreshes (scoped-sync phase 2) are exempt: the job
    # fetches ONE detail page, and a refresh must never eat the
    # account's sync window — nor set the clock for later syncs
    # (priors below are filtered the same way).
    if job.get("sync_vin"):
        return False
    covered = _dealership_covered(uid)
    priors = [
        p for p in (
            db.table("scrape_jobs")
            .select("id, started_at, sync_mode, sync_vin")
            .eq("user_id", uid)
            .execute()
        ).data or []
        if not p.get("sync_vin")
    ]
    now = datetime.now(timezone.utc)
    block = _sync_cadence_block(uid, job, settings_row, covered, priors, now)
    if not block:
        return False
    unlock = block.get("unlock")
    try:
        db.table("scrape_jobs").update({
            "not_before": unlock.isoformat() if unlock else None,
            "block_reason": block.get("reason"),
            "deferred_at": now.isoformat(),
        }).eq("id", job["id"]).execute()
    except Exception as e:
        # The stamp is bookkeeping; the REFUSAL is the fence. Even if
        # the write fails (e.g. the additive columns are somehow
        # absent), the crawl still does not run inside the window —
        # the next dispatch simply re-evaluates the unstamped row.
        print(
            f"[!] Sync cadence: deferral stamp failed for job "
            f"{job['id']} ({e}); refusing the crawl anyway."
        )
    print(
        f"[!] Sync cadence: job {job['id']} deferred for user "
        f"{uid[:8]} until {unlock} — {block.get('reason')}"
    )
    return True
# ==============================================================================
# ====================== SYNC CADENCE GUARD END ================================
# ==============================================================================

# ==============================================================================
# ====================== AUTO-SYNC SWITCH START ================================
# ==============================================================================
# Auto-sync switch (Matthew, 2026-10-29): the Dashboard header switch
# writes user_settings.auto_sync_enabled (additive column, DEFAULT
# true). A user who turns it OFF is skipped by AUTO runs — runs that
# serve no pending scrape_jobs row. A run serving a user-requested
# job (the app's Sync button) NEVER consults the flag: manual sync
# always works, and the auto-post pass that follows a served sync is
# untouched. Fail-open: the flag bites only on an explicit False; an
# absent column/value, a missing settings row, or any other shape
# means ON (today's behavior for every account).
def _auto_sync_skipped_uids(users, serving_job):
    """UIDs an AUTO run must skip because the user turned auto-sync
    off. Pure: `users` is the loaded user_settings rows; `serving_job`
    is True when this run serves a pending user-requested job — then
    the answer is always []."""
    if serving_job:
        return []
    skipped = []
    for u in users or []:
        row = u or {}
        uid = row.get("user_id")
        if uid and row.get("auto_sync_enabled") is False:
            skipped.append(uid)
    return skipped
# ==============================================================================
# ======================= AUTO-SYNC SWITCH END =================================
# ==============================================================================

# ==============================================================================
# VACATION MODE (changed 2026-12-17, Matthew): vacation mode no longer
# gates this scraper. A vacation account syncs like any other account
# and the postpasses queue whatever needs fixing; execution stays
# paused because the helper, the Instagram finisher, and the render
# workers still honor the flag, so the queued work runs on its own
# when vacation mode is turned off.

# ==============================================================================
# ====================== SCRAPER ENTRYPOINT START ==============================
# ==============================================================================

# ==============================================================================
# ==================== MULTI USED LINKS (2026-11-05) ============================
# ==============================================================================
# An account may save up to five USED inventory links: the primary
# (user_settings.used_url, the only used link that existed before
# today) plus extras in user_settings.extra_used_urls (jsonb list,
# added 2026-11-05). The account's USED lot list is [primary if
# non-empty] + extras — trimmed, deduped, order preserved, capped at
# MAX_USED_FEEDS total. New and Certified stay single-link, so the
# storage generalizes by condition later without a migration.
#
# Lot identity: the primary keeps feed key "used_url", so every
# source_key stamp, scoped-sync fence and playbook written before
# this feature stays valid byte-for-byte. Extras get positional keys
# "used_url_2".."used_url_5" plus a lot_tag ("#u" + 6 hex chars of
# the sha1 of the full URL) which scraper_next appends to its
# host|condition site_key — two used pages on ONE host (say
# /used-cars/ and /used-trucks/) must never share a playbook, a
# learned count band, a quarantine, or a resume slot. Primary /
# Certified / New feeds carry lot_tag "" so their site keys remain
# exactly today's.

MAX_USED_FEEDS = 5


def _clean_url_list(values):
    """Trim, drop empties and non-strings, dedupe (exact string,
    first occurrence wins). Pure."""
    out = []
    for v in values or []:
        if not isinstance(v, str):
            continue
        s = v.strip()
        if s and s not in out:
            out.append(s)
    return out


def used_feed_urls(user_cfg):
    """The account's ordered USED source URLs: primary first, then
    extra_used_urls, deduped across both, capped at MAX_USED_FEEDS
    total. Pure."""
    cfg = user_cfg or {}
    urls = []
    primary = cfg.get("used_url")
    if isinstance(primary, str) and primary.strip():
        urls.append(primary.strip())
    extras = cfg.get("extra_used_urls")
    if isinstance(extras, str):
        try:
            extras = json.loads(extras)
        except Exception:
            extras = []
    if isinstance(extras, list):
        urls.extend(_clean_url_list(extras))
    return _clean_url_list(urls)[:MAX_USED_FEEDS]


def _lot_tag(url):
    return "#u" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:6]


def enumerate_feeds(user_cfg):
    """The account's crawl lots, in crawl order: every USED link
    (primary first), then Certified, then New — the historical order
    of the three original lots is unchanged. Each feed is
    {url, condition, key, lot_tag}. Pure: scraper_next enumerates
    through this same function so the two crawlers can never
    disagree about what a lot is."""
    cfg = user_cfg or {}
    feeds = []
    for i, url in enumerate(used_feed_urls(cfg)):
        if i == 0:
            feeds.append({
                "url": url, "condition": "Used",
                "key": "used_url", "lot_tag": ""
            })
        else:
            feeds.append({
                "url": url, "condition": "Used",
                "key": f"used_url_{i + 1}",
                "lot_tag": _lot_tag(url)
            })
    certified = cfg.get("certified_url")
    if isinstance(certified, str) and certified.strip():
        feeds.append({
            "url": certified.strip(), "condition": "Certified Pre-Owned",
            "key": "certified_url", "lot_tag": ""
        })
    new = cfg.get("new_url")
    if isinstance(new, str) and new.strip():
        feeds.append({
            "url": new.strip(), "condition": "New",
            "key": "new_url", "lot_tag": ""
        })
    return feeds


def expand_scope_keys(picked, feeds):
    """Scope keys for a scoped run: the job's picked settings keys,
    with "used_url" expanded to every used lot key the account
    actually has (primary + extras), so a 'Used only' run crawls all
    the used links and its stale-pass fence covers all their cars.
    Pure."""
    scope = set(picked or [])
    if "used_url" in scope:
        for f in feeds or []:
            k = f.get("key") or ""
            if k == "used_url" or k.startswith("used_url_"):
                scope.add(k)
    return scope


# ==============================================================================
# ==================== HELPER-SERVED DWS SERVER SKIP ===========================
# ==============================================================================
# HELPER-SERVED DWS SERVER SKIP (Matthew, 2026-11-05): DealerCenter
# DWS accounts that a live helper syncs are the HELPER's territory —
# the server must never crawl them. The 2026-11-05 incident: a server
# run adopted Mike Thompson's owner-force sync job before the helper's
# claim poll, crawled his two DWS storefronts in degraded form (38 of
# the real 54 VINs), retired 16 live cars via the stale pass, and
# overwrote rich galleries with thin 1-2-photo sets. Helper 2.84
# hardened the helper's side of those holes; this skip removes the
# server's side by construction: for a helper-served DWS account the
# server does not crawl at all, in any run shape.
#
# DETECTION — BOTH prongs must hold:
#   (b) HELPER SERVICE (checked first; pure DB/settings reads):
#       a user_settings heartbeat (helper_seen_at within 7 days with
#       a helper_version on file), OR a scrape_jobs row stamped with
#       helper_seen_vins within the last 30 days (only the helper
#       writes those stamps).
#   (a) DWS PLATFORM: the account's inventory carries the DWS media
#       fingerprint (photo covers on imagescf.dealercenter.net — the
#       platform's own media host, stored evidence the platform
#       itself served), OR a live probe of a feed URL passes the
#       parser's existing fingerprint gate (_dws_is_platform) on
#       crawl_dws_feed's own transports.
# A DWS account with NO helper service is still crawled (the server
# is its only path); a non-DWS account is never skipped (its feeds
# fail the fingerprint and its media is not DWS). Fail-open
# throughout: any error answers "not skipped" — today's behavior.
#
# HOOKS (all in run_scraper):
#   * USER_ID job runs: evaluated BEFORE the cadence guard, so a
#     skipped job is left PENDING — never crawled, never completed,
#     never cadence-failed — for the helper's claim/repair cycle.
#     force_override jobs included: an owner Force Scrape for such an
#     account thereby hands the job to the helper (intended).
#   * The crawl loop (sweeps and no-job USER_ID runs): the account is
#     skipped whole — no crawl, no stale marks, no sync summary, no
#     auto-post pass (its queueing arrives via postpass only).
#   * 'postpass' jobs are NEVER skipped: they are the server's own
#     no-crawl work, handled (and returned) before this check is
#     reached, and the job-shape exclusion below fences them again.
#   * Job shapes the helper never claims (its claim selector excludes
#     sync_vin and sync_scope rows) are also excluded: the server
#     stays their only path, exactly as today.
# Every skip writes a scraper_run_log row (event 'server_skip') and a
# print line naming the account; a skip is never a failure anywhere.
_HELPER_DWS_VERDICTS = {}  # uid -> (verdict, full_probe_done)
_HELPER_DWS_DETAILS = {}   # uid -> evidence detail for the log row
_HELPER_DWS_RUN_ID = None


def _helper_service_evidence(uid, settings_row):
    """Prong (b): (True, detail) when the account shows live helper
    service, else (False, {}). Settings heartbeat first (no query),
    then the stamped-jobs leg (one bounded query)."""
    now = datetime.now(timezone.utc)
    row = settings_row or {}
    seen = _parse_job_ts(row.get("helper_seen_at"))
    if seen is not None and row.get("helper_version"):
        if now - seen <= timedelta(days=7):
            return True, {
                "leg": "heartbeat",
                "helper_seen_at": row.get("helper_seen_at"),
                "helper_version": row.get("helper_version"),
            }
    try:
        cutoff = (now - timedelta(days=30)).isoformat()
        rows = (
            db.table("scrape_jobs")
            .select("id, started_at, helper_seen_vins")
            .eq("user_id", uid)
            .gte("started_at", cutoff)
            .execute()
        ).data or []
        for r in rows:
            vins = r.get("helper_seen_vins")
            if isinstance(vins, list) and len(vins) > 0:
                return True, {
                    "leg": "stamped_job",
                    "job_id": r.get("id"),
                    "started_at": r.get("started_at"),
                    "vins": len(vins),
                }
    except Exception as e:
        print(f"[!] Helper-service evidence warning ({uid[:8]}): {e}")
    return False, {}


def _inventory_dws_media_evidence(uid):
    """Stored rung of prong (a): any active inventory row whose cover
    photo lives on imagescf.dealercenter.net — the DWS platform's
    media host (see the DEALERCENTER DWS PLATFORM notes: all DWS
    gallery media, including the shared placeholder, is served from
    it). A sample of covers is representative: on a DWS account every
    cover is that host."""
    try:
        rows = (
            db.table("scraped_inventory")
            .select("image_url")
            .eq("user_id", uid)
            .eq("is_active", True)
            .limit(1000)
            .execute()
        ).data or []
        return any(
            "imagescf.dealercenter.net" in (r.get("image_url") or "")
            for r in rows
        )
    except Exception:
        return False


async def _dws_probe_fingerprint(request, page, url):
    """Prong (a), live rung: True when `url`'s listing page carries
    the DWS fingerprint, over crawl_dws_feed's own two transports
    (request first, browser page second). Either transport may be
    None (pre-browser calls pass only a request context); a transport
    that errors or misses simply falls through to the next."""
    if request is not None:
        try:
            resp = await request.get(url, timeout=20000)
            if resp.status == 200 and _dws_is_platform(await resp.text()):
                return True
        except Exception:
            pass
    if page is not None:
        try:
            r = await page.goto(url, wait_until="commit", timeout=30000)
            if r is not None and r.status != 404:
                await asyncio.sleep(2)
                if _dws_is_platform(await page.content()):
                    return True
        except Exception:
            pass
    return False


async def _helper_served_dws(uid, settings_row, request=None, page=None):
    """True when this account is helper-served DWS (both prongs).
    Cached per run: a positive verdict is final; a negative one is
    re-probed only when a later call brings the browser page rung the
    earlier call lacked. Fail-open: any error answers False."""
    cached = _HELPER_DWS_VERDICTS.get(uid)
    if cached and (cached[0] or cached[1]):
        return cached[0]
    verdict = False
    detail = {}
    try:
        ev_ok, ev_detail = _helper_service_evidence(uid, settings_row)
        detail["evidence"] = ev_detail
        if ev_ok:
            dws = _inventory_dws_media_evidence(uid)
            detail["media"] = dws
            if not dws:
                for f in enumerate_feeds(settings_row):
                    if await _dws_probe_fingerprint(request, page, f["url"]):
                        dws = True
                        detail["probe_url"] = f["url"]
                        break
            verdict = bool(dws)
    except Exception as e:
        print(
            f"[!] Helper-served DWS check warning ({uid[:8]}): {e} "
            "(proceeding with the crawl)"
        )
        verdict = False
    _HELPER_DWS_VERDICTS[uid] = (verdict, page is not None or verdict)
    if verdict:
        _HELPER_DWS_DETAILS[uid] = detail
    return verdict


def _helper_dws_job_excluded(job):
    """Job shapes the server-skip must never strand: 'postpass' (the
    server's own no-crawl work — fenced again here although the
    postpass block returns before this is consulted) and the shapes
    the helper never claims (single-VIN refreshes and scoped syncs;
    its claim selector excludes both), for which the server remains
    the only path."""
    if not job:
        return True
    if job.get("sync_mode") == "postpass":
        return True
    if job.get("sync_vin"):
        return True
    if job.get("sync_scope"):
        return True
    return False


def _log_helper_dws_skip(uid, settings_row, job):
    """One print line + one scraper_run_log row per skip (the row
    shape mirrors scraper_next's heartbeat rows). Fail-open: logging
    never disturbs the run."""
    global _HELPER_DWS_RUN_ID
    row = settings_row or {}
    store = row.get("dealership_name") or row.get("store_name") or "User Store"
    print(
        f"[*] Helper-served DWS — server skip: user {uid[:8]} ({store}); "
        "the helper is this account's sync of record."
    )
    try:
        if _HELPER_DWS_RUN_ID is None:
            _HELPER_DWS_RUN_ID = (
                f"prod-{os.getpid()}-"
                + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
            )
        db.table("scraper_run_log").insert({
            "run_id": _HELPER_DWS_RUN_ID,
            "user_id": uid,
            "site_key": None,
            "event": "server_skip",
            "detail": {
                "reason": "helper-served DWS — server skip",
                "job_id": (job or {}).get("id"),
                "sync_mode": (job or {}).get("sync_mode"),
                "evidence": _HELPER_DWS_DETAILS.get(uid) or {},
            },
        }).execute()
    except Exception as e:
        print(f"[!] Helper-served DWS skip log warning ({uid[:8]}): {e}")
# ==============================================================================
# ==================== HELPER-SERVED DWS SERVER SKIP END =======================
# ==============================================================================


async def run_scraper():

    active_job_id = None
    active_job_mode = None
    active_job = None
    target_settings_row = None
    _due_deferred = {}  # uid -> [deferred job ids due for pickup]
    _deferred_crawled = {}  # uid -> units synced by this sweep

    target_uid = os.environ.get("USER_ID")

    print(f"USER_ID => {target_uid}")

    if SCRAPE_LIMIT:

        print(f"[*] TEST MODE: SCRAPE_LIMIT={SCRAPE_LIMIT} vehicles per user. Stale pass disabled for capped runs.")

    if target_uid and target_uid.strip():

        pending_job = (
            db.table("scrape_jobs")
            .select("*")
            .eq("user_id", target_uid.strip())
            .eq("status", "pending")
            .execute()
        )

        print(
            f"PENDING JOBS FOUND => {len(pending_job.data or [])}"
        )

        if pending_job.data:

            # CADENCE DEFERRALS (2026-11-12): a pending row stamped
            # with a future not_before is a deferred job whose window
            # has not opened — it is not adoptable yet, and this run
            # must NOT fall through to a no-job crawl of the user
            # (that would defeat the deferral). Adopt the latest DUE
            # job; if every pending job is still deferred, there is
            # nothing to do.
            _now_adopt = datetime.now(timezone.utc)
            _due_jobs = []
            for _j in pending_job.data:
                _nb = _parse_job_ts(_j.get("not_before"))
                if _nb is None or _nb <= _now_adopt:
                    _due_jobs.append(_j)
            if not _due_jobs:
                print(
                    "[*] All pending jobs for this user are cadence-"
                    "deferred and not yet due. Nothing to do."
                )
                return

            latest_job = max(
                _due_jobs,
                key=lambda x: x["started_at"]
            )

            active_job_id = latest_job["id"]
            active_job_mode = latest_job.get("sync_mode")
            active_job = latest_job

        print(
            f"ACTIVE_JOB_ID => {active_job_id}"
        )

        res = (
            db.table("user_settings")
            .select("*")
            .eq("user_id", target_uid.strip())
            .execute()
        )

        target_settings_row = (res.data or [None])[0]

        users_to_scrape = res.data or []

    else:

        res = (
            db.table("user_settings")
            .select("*")
            .execute()
        )

        users_to_scrape = res.data or []

        # CADENCE DEFERRAL PICKUP (2026-11-12): this sweep crawls
        # every eligible user anyway, so a deferred job whose window
        # has opened completes truthfully when its user is actually
        # crawled below (recorded in _deferred_crawled). Users the
        # sweep skips (auto-sync off, helper-served DWS) never enter
        # that record, so their deferred jobs stay pending.
        try:
            _due_rows = (
                db.table("scrape_jobs")
                .select("id, user_id, not_before")
                .eq("status", "pending")
                .lte("not_before", datetime.now(timezone.utc).isoformat())
                .execute()
            ).data or []
            for _r in _due_rows:
                if _r.get("user_id") and _r.get("id"):
                    _due_deferred.setdefault(_r["user_id"], []).append(_r["id"])
        except Exception as e:
            print(f"[!] Deferred-job pickup read failed (non-fatal): {e}")

    # POSTPASS (2026-11-05): a helper-side DWS sync that completes a
    # full crawl stamps its assembled seen-VIN set on its job row
    # (helper_seen_vins) and leaves ONE 'postpass' job behind
    # (source_job_id -> the sync row). The adoption above just picked
    # it up. The pass is the ONLY work here: no crawl (the server
    # cannot reach these sites at all — that is why the helper syncs
    # them), no stale pass, no cadence involvement. It calls the
    # EXISTING _auto_post_filtered over exactly the helper's seen
    # set, so every posting rule (filters, waiver, dedupe, daily
    # allowance) stays single-sourced in that one function. A
    # missing/empty seen set runs the pass with an EMPTY fence —
    # which queues nothing — and never falls back to an unfenced
    # pass. cars_synced on the postpass row carries the pass's
    # queued count (semantic reuse: on sync rows it counts cars the
    # job landed; here it counts posts the pass queued).
    if active_job is not None and active_job.get("sync_mode") == "postpass":
        pp_uid = (target_uid or "").strip()
        pp_seen = set()
        pp_src = active_job.get("source_job_id")
        if pp_src:
            try:
                src_rows = (
                    db.table("scrape_jobs")
                    .select("helper_seen_vins")
                    .eq("id", pp_src)
                    .execute()
                ).data or []
                if src_rows and isinstance(
                    src_rows[0].get("helper_seen_vins"), list
                ):
                    pp_seen = {
                        str(v) for v in src_rows[0]["helper_seen_vins"] if v
                    }
            except Exception as e:
                print(
                    f"[!] Postpass {active_job['id']}: source-job read "
                    f"failed ({e}); running with an empty seen set."
                )
        pp_queued = _auto_post_filtered(pp_uid, only_vins=pp_seen)
        try:
            db.table("scrape_jobs").update({
                "status": "completed",
                "completed_at": datetime.now(timezone.utc).isoformat(),
                "cars_synced": pp_queued,
            }).eq("id", active_job["id"]).execute()
        except Exception as e:
            print(f"[!] Postpass {active_job['id']}: completion write failed ({e})")
        print(
            f"[✓] Postpass job {active_job['id']}: queued {pp_queued} "
            f"post(s) for user {pp_uid[:8]} from {len(pp_seen)} "
            "helper-seen VIN(s). No crawl performed."
        )
        return

    # HELPER-SERVED DWS SERVER SKIP (Matthew, 2026-11-05): this run
    # adopted a job for an account the helper serves on a DWS site —
    # hand the job to the helper untouched: no crawl, no completion,
    # and (by sitting BEFORE the cadence guard below) never a
    # cadence failure. 'postpass' jobs returned above and never reach
    # here; sync_vin / sync_scope jobs are excluded (the helper never
    # claims those shapes). The stored-evidence rungs usually decide
    # without any fetch; when they miss, one live probe over a
    # throwaway request context gets its chance before the guard.
    if active_job is not None and not _helper_dws_job_excluded(active_job):
        _skip_uid = (target_uid or "").strip()
        _skip = False
        try:
            _skip = await _helper_served_dws(_skip_uid, target_settings_row)
            if not _skip:
                async with async_playwright() as _pw:
                    _req = await _pw.request.new_context()
                    try:
                        _skip = await _helper_served_dws(
                            _skip_uid, target_settings_row, request=_req
                        )
                    finally:
                        await _req.dispose()
        except Exception as e:
            print(
                f"[!] Helper-served DWS skip warning ({_skip_uid[:8]}): "
                f"{e} (proceeding as a normal job run)"
            )
            _skip = False
        if _skip:
            _log_helper_dws_skip(_skip_uid, target_settings_row, active_job)
            print(
                f"[*] Job {active_job_id} left pending for the helper "
                "(helper-served DWS — server skip)."
            )
            return

    # FREE TIER (2026-12-21): a job served for a free-expired
    # account completes with 0 cars instead of crawling — the
    # inventory is frozen at its last update until the account
    # upgrades. Mirrors the anchor completion below: the row must
    # not stay pending to be re-adopted by every later run.
    if active_job is not None and target_settings_row is not None:
        _job_free_state, _job_free_ends = _free_state_scraper(target_settings_row)
        if _job_free_state == "expired":
            print(
                f"[*] Free plan ended for user {(target_uid or '')[:8]}: "
                "completing this sync job without crawling (inventory frozen)."
            )
            try:
                db.table("scrape_jobs").update({
                    "status": "completed",
                    "completed_at": datetime.now(timezone.utc).isoformat(),
                    "cars_synced": 0,
                }).eq("id", active_job["id"]).execute()
            except Exception as e:
                print(f"[!] Free-frozen job completion stamp failed (non-fatal): {e}")
            return

    # AUTO-SYNC SWITCH (Matthew, 2026-10-29): in an AUTO run (this
    # run serves no pending job), drop users who turned auto-sync
    # off — visibly, never silently. A run serving a user-requested
    # job walks straight past: manual sync always works.
    _auto_sync_skipped = _auto_sync_skipped_uids(
        users_to_scrape, active_job is not None
    )
    if _auto_sync_skipped:
        for _skipped_uid in _auto_sync_skipped:
            print(
                f"[*] Auto-sync OFF for user {_skipped_uid[:8]}: "
                "skipping this auto run (manual sync still works)."
            )
        print(
            f"[*] Auto-sync: skipped {len(_auto_sync_skipped)} of "
            f"{len(users_to_scrape)} account(s) with auto-sync off."
        )
        _auto_sync_skipped_set = set(_auto_sync_skipped)
        users_to_scrape = [
            u for u in users_to_scrape
            if u.get("user_id") not in _auto_sync_skipped_set
        ]
    # FREE TIER (2026-12-21): a free-expired account's inventory is
    # frozen — auto runs skip it entirely. (A run serving its own
    # queued job was already stopped by the completion above.)
    # Free accounts still inside their window crawl normally:
    # their daily scrape is the product.
    _free_expired_uids = set()
    for _u in users_to_scrape:
        _fs, _fe = _free_state_scraper(_u)
        if _fs == "expired":
            _free_expired_uids.add(_u.get("user_id"))
    if _free_expired_uids:
        for _skipped_uid in sorted(_free_expired_uids):
            print(
                f"[*] Free plan ended for user {(_skipped_uid or '')[:8]}: "
                "inventory frozen — skipping this run."
            )
        users_to_scrape = [
            u for u in users_to_scrape
            if u.get("user_id") not in _free_expired_uids
        ]

    # PREFERRED SYNC TIME ANCHOR (2026-11-25): an anchor job is an
    # AUTO sync wearing a job row — the box scheduler queues it so
    # the insert dispatches this run — so unlike a manual Sync job
    # it DOES honor the auto-sync switch. The scheduler already
    # refuses to queue anchors for off accounts; this is the
    # backstop for a switch flipped between queue and run. The row
    # is completed (0 cars), never left pending to be re-adopted
    # by every later run. Fail-open like the switch itself: only an
    # explicit False on a loaded settings row bites.
    if active_job is not None and active_job.get("sync_mode") == "anchor":
        if target_settings_row is not None and target_settings_row.get("auto_sync_enabled") is False:
            print(
                f"[*] Preferred sync anchor for user {(target_uid or '')[:8]} "
                "skipped — auto-sync is OFF. Completing the anchor row."
            )
            try:
                db.table("scrape_jobs").update({
                    "status": "completed",
                    "completed_at": datetime.now(timezone.utc).isoformat(),
                    "cars_synced": 0,
                }).eq("id", active_job["id"]).execute()
            except Exception as e:
                print(f"[!] Anchor completion stamp failed (non-fatal): {e}")
            return

    # SYNC CADENCE GUARD (Matthew, 2026-10-26): refuse a user-requested
    # job that lands inside the account's sync window. active_job is
    # set only when this run serves a pending job for USER_ID, so
    # scheduled runs (no job) walk straight past. Fail-open: any guard
    # error is logged and the crawl proceeds.
    if active_job is not None:
        try:
            if _apply_sync_cadence_guard(
                (target_uid or "").strip(), active_job, target_settings_row
            ):
                return
        except Exception as e:
            print(f"[!] Sync cadence guard warning (non-fatal, proceeding): {e}")

    if not users_to_scrape:

        print(
            "[-] No user accounts with configured dealership settings found."
        )

        return

    print(
        f"[*] Found {len(users_to_scrape)} account(s) registered in database."
    )

    total_synced_all = 0
    auto_post_uids = set()
    scoped_seen = {}
    _helper_dws_skipped_uids = set()

    async with async_playwright() as p:

        browser = await p.chromium.launch(
            headless=True,
            args=[
                "--no-sandbox",
                "--disable-setuid-sandbox",
                "--disable-dev-shm-usage"
            ]
        )

        context = await browser.new_context(
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
            viewport={"width": 1920, "height": 1080}
        )

        page = await context.new_page()

        for user_cfg in users_to_scrape:

            active_uid = user_cfg.get("user_id")

            if not active_uid:
                continue

            store_name = (
                user_cfg.get("dealership_name")
                or user_cfg.get("store_name")
                or "User Store"
            )

            page_modifier = (
                user_cfg.get("page_modifier")
                or "?pt={page}"
            )

            # MULTI USED LINKS (2026-11-05): the lot list comes from
            # the one shared enumeration — primary + extra USED links,
            # then Certified, then New. For an account with no extras
            # this returns exactly the historical three lots.
            feeds_to_crawl = enumerate_feeds(user_cfg)

            # SINGLE-CAR REFRESH (phase 2): the job owner's own job
            # may name one VIN; that run refreshes just that car.
            job_vin = None
            if active_job is not None and active_uid == (target_uid or "").strip():
                _raw_vin = active_job.get("sync_vin")
                if isinstance(_raw_vin, str) and _raw_vin.strip():
                    job_vin = _raw_vin.strip()

            # SCOPED SYNC: only the run serving the job owner's own
            # pending job may be scoped, and only to that job's keys.
            job_scope = None
            if active_job is not None and active_uid == (target_uid or "").strip():
                _raw_scope = active_job.get("sync_scope")
                if isinstance(_raw_scope, list):
                    _picked = [
                        k for k in _raw_scope
                        if k in ("used_url", "certified_url", "new_url")
                    ]
                    if _picked:
                        # "used_url" in a job's scope means the whole
                        # USED family (primary + extra links) — expand
                        # to the lot keys this account actually has so
                        # the feed filter and the stale-pass fence
                        # both cover every used link.
                        job_scope = expand_scope_keys(_picked, feeds_to_crawl)
            if job_scope is not None:
                feeds_to_crawl = [
                    f for f in feeds_to_crawl if f["key"] in job_scope
                ]
                print(
                    f"[*] Scoped sync for {store_name}: crawling only "
                    f"{sorted(job_scope)} ({len(feeds_to_crawl)} feed(s))."
                )
                if not feeds_to_crawl:
                    print(
                        f"[-] Scoped sync for {store_name}: none of the "
                        "scoped sources are configured. Nothing to do."
                    )
                    continue

            if not feeds_to_crawl:

                print(
                    f"[-] Skipping User {active_uid[:8]} ({store_name}): No inventory URLs entered yet."
                )

                continue

            # HELPER-SERVED DWS SERVER SKIP (Matthew, 2026-11-05):
            # sweeps and no-job runs skip such an account whole — no
            # crawl, no tally, no stale pass, no auto-post pass. When
            # this run serves a job for THIS user, the pre-guard check
            # already had its say; this is the same verdict with the
            # browser rung available — but never for the job shapes
            # the helper cannot claim (those stay the server's job).
            _serving_this_user = (
                active_job is not None
                and active_uid == (target_uid or "").strip()
            )
            if not (
                _serving_this_user and _helper_dws_job_excluded(active_job)
            ):
                if await _helper_served_dws(
                    active_uid, user_cfg, context.request, page
                ):
                    _helper_dws_skipped_uids.add(active_uid)
                    _log_helper_dws_skip(
                        active_uid, user_cfg,
                        active_job if _serving_this_user else None,
                    )
                    continue

            print("\n=======================================================")
            print(f"[*] Crawling for User: {active_uid}")
            print(f"[*] Store: {store_name}")
            print("=======================================================")
            user_units_synced = 0
            # Stale tracking for this user: every VIN seen across all feeds,
            # and whether the crawl stayed clean enough to trust a stale pass.
            user_seen_vins = set()
            user_had_error = False

            # Effective cap for THIS user (see TEST_SYNC_LIMIT note): the
            # pending job's sync_mode wins over the env when this run is
            # serving that job; otherwise the env input rules.
            effective_limit = SCRAPE_LIMIT
            if active_job_mode and active_uid == (target_uid or "").strip():
                if active_job_mode == "test":
                    effective_limit = TEST_SYNC_LIMIT
                elif active_job_mode == "full":
                    effective_limit = 0
                print(
                    f"[*] Sync mode for this user: {active_job_mode} -> cap "
                    f"{effective_limit if effective_limit else 'none (full pull)'}"
                )

            # Sync-summary tally: open this user's accumulator (and
            # snapshot their stored inventory) BEFORE the crawl's
            # first push — the baseline is only honest pre-crawl.
            _prod_tally_start_user(active_uid)

            if job_vin:
                _synced_one = await _sync_single_vin(context, active_uid, job_vin)
                total_synced_all += _synced_one
                _prod_tally_finish_user(active_uid, 1 if _synced_one else 0)
                if active_job_mode == "repair":
                    # PHOTO-REPAIR job (2026-11-05): a maintenance
                    # refresh of one car's collected data (the bulk
                    # photo under-collection fleet repair). It queues
                    # NOTHING — no price updates, no auto-post
                    # consideration; the car simply becomes eligible
                    # at the user's next regular sync like any other
                    # inventory change. Only rows inserted with
                    # sync_mode='repair' take this quiet path; the
                    # app's own Sync-this-car jobs ('full') keep the
                    # drift + auto-post behavior below, byte-identical.
                    print(
                        f"[✓] Photo-repair refresh for {store_name}: "
                        f"{job_vin} refreshed, nothing queued."
                    )
                elif _synced_one:
                    # The drift pass is DB-only and global: if the
                    # refresh moved a posted car's price, its update
                    # queues here. Auto-post may consider ONLY the
                    # refreshed car (the D2 rule at single-car scale).
                    _queue_price_updates(active_uid)
                    _prod_tally_note_posts(
                        active_uid,
                        _auto_post_filtered(active_uid, only_vins={job_vin}),
                    )
                    _prod_tally_restamp_finished(active_uid)
                print(
                    f"[✓] Completed single-car refresh for {store_name}: "
                    f"{_synced_one} unit(s) synced."
                )
                continue

            for feed in feeds_to_crawl:

                if effective_limit and user_units_synced >= effective_limit:

                    print(
                        f"[*] SCRAPE_LIMIT of {effective_limit} reached. Skipping remaining feeds for this user."
                    )

                    break

                base_url = feed["url"]
                condition = feed["condition"]

                print(
                    f"[*] Crawling feed: {condition} -> {base_url}"
                )

                # DEALERCENTER DWS (2026-11-05): if this feed's listing
                # is a DealerCenter DWS page, enumerate it over the
                # platform's own HTTP data path instead of the browser
                # card matrix (which cannot see its cards at all).
                # crawl_dws_feed returns None for every other platform,
                # so existing sites fall through byte-identically.
                _dws = await crawl_dws_feed(
                    context,
                    page,
                    base_url,
                    condition,
                    active_uid,
                    (effective_limit - user_units_synced) if effective_limit else 0,
                )
                if _dws is not None:
                    dws_cars, dws_complete = _dws
                    if not dws_complete:
                        # A later listing page failed: this run does
                        # not know the whole lot, so it must not feed
                        # the stale pass (same rule as a crawl error).
                        user_had_error = True
                    if effective_limit and len(dws_cars) > effective_limit - user_units_synced:
                        dws_cars = dws_cars[: effective_limit - user_units_synced]
                    if dws_cars:
                        user_seen_vins.update(
                            c["vin"] for c in dws_cars if c.get("vin")
                        )
                        enriched = await enrich_cars_with_vdp(context, dws_cars)
                        if enriched:
                            print(
                                f"[++] VDP enrichment: {enriched}/{len(dws_cars)} cars got full photo galleries"
                            )
                        _stripped = _strip_shared_placeholder_photos(dws_cars)
                        if _stripped:
                            print(
                                f"[*] DealerCenter DWS: dropped the shared default photo from {_stripped} car(s) with no real photos"
                            )
                        for _car in dws_cars:
                            _car["source_key"] = feed["key"]
                        saved = push_batch_to_supabase(dws_cars)
                        _prod_tally_register_push(active_uid, dws_cars, saved)
                        user_units_synced += saved
                        print(
                            f"[+] [{store_name}] Page 1 (DealerCenter DWS): Synced {saved} units"
                        )
                    else:
                        print(
                            f"[-] DealerCenter DWS: no cars parsed on {condition}."
                        )
                    continue

                seen_vins = set()

                for pt in range(1, MAX_PAGES_PER_FEED + 1):

                    url = build_page_url(
                        base_url,
                        page_modifier,
                        pt
                    )

                    try:

                        response = await page.goto(
                            url,
                            wait_until="commit",
                            timeout=30000
                        )

                        if response and response.status == 404:

                            print(
                                f"[!] 404 Page Not Found: {url}"
                            )

                            if pt == 1:
                                # Feed URL itself is broken: do not trust
                                # this run for stale marking.
                                user_had_error = True
                                _prod_tally_note_error(active_uid, "feed_http_404")

                            break

                        if response and pt == 1 and response.status != 200:

                            # Any other non-200 on page 1 (403 / 429 /
                            # 5xx) means the feed never loaded: end
                            # this source's run as an ERROR with a
                            # machine-readable reason on the summary
                            # row, instead of falling through to an
                            # extraction that "completes" with 0 cars
                            # (hands-free audit #6/#22, 2026-11-12).
                            print(
                                f"[!] Feed returned HTTP {response.status} on page 1: {url}"
                            )

                            user_had_error = True
                            _prod_tally_note_error(
                                active_uid, f"feed_http_{response.status}"
                            )

                            break

                    except Exception as e:

                        print(
                            f"[!] Navigation error: {e}"
                        )

                        user_had_error = True

                    await asyncio.sleep(2)

                    try:

                        cars = await extract_cards_from_page(
                            page,
                            default_condition=condition,
                            active_uid=active_uid
                        )

                    except Exception as e:

                        print(
                            f"[!] Extraction error on {url}: {e}"
                        )

                        user_had_error = True

                        break

                    if not cars:

                        print(
                            f"[-] No cards found on page {pt}. Finished {condition}."
                        )

                        break

                    if effective_limit:

                        remaining = effective_limit - user_units_synced

                        if remaining <= 0:

                            print(
                                f"[*] SCRAPE_LIMIT of {effective_limit} reached for this user. Stopping test crawl."
                            )

                            break

                        if len(cars) > remaining:

                            cars = cars[:remaining]

                    vins = {
                        c["vin"]
                        for c in cars
                        if c.get("vin")
                    }

                    if vins.issubset(seen_vins):

                        print(
                            f"[-] Duplicate batch on page {pt}. Finished {condition}."
                        )

                        break

                    seen_vins.update(vins)

                    user_seen_vins.update(vins)

                    # VDP enrichment: full photo gallery + advertised final
                    # price + spec colors from each car's detail page.
                    enriched = await enrich_cars_with_vdp(context, cars)

                    if enriched:

                        print(
                            f"[++] VDP enrichment: {enriched}/{len(cars)} cars got full photo galleries"
                        )

                    # Stamp the producing source on every record
                    # (scoped-sync bookkeeping; the column is nullable
                    # and pre-feature rows simply stay NULL).
                    for _car in cars:
                        _car["source_key"] = feed["key"]

                    saved = push_batch_to_supabase(cars)

                    _prod_tally_register_push(active_uid, cars, saved)

                    user_units_synced += saved

                    print(
                        f"[+] [{store_name}] Page {pt}: Synced {saved} units"
                    )

                    await asyncio.sleep(1)

            total_synced_all += user_units_synced

            # Stale pass: only after a fully clean crawl that actually saw
            # cars. Any navigation/extraction error, or an empty result,
            # means "we don't know" — and "don't know" never deactivates
            # a dealer's inventory.
            if effective_limit:

                print(
                    f"[!] Stale pass skipped for {store_name}: capped test run (SCRAPE_LIMIT={effective_limit}) never deactivates inventory."
                )

            elif user_seen_vins and not user_had_error:

                mark_stale_inventory(active_uid, user_seen_vins, scope_keys=job_scope)

                # Listing price sync: queue one price-update job per
                # live listing whose dealer price has drifted from
                # the price it posted at. Never a post: the rows are
                # exempt from the daily cap, the usage counters and
                # post pacing on every surface that counts.
                _queue_price_updates(active_uid)

                # Exit-delete bounded retry (2026-11-12): the stale
                # pass above only scans is_active=True -> False
                # transitions, so a car whose delete already FAILED
                # was never re-queued. This clean crawl just proved
                # the lot; cars still exited with aged-out failures
                # get one fresh delete row (bounded: 24h backoff,
                # max 3 attempts).
                _queue_exit_delete_retries(active_uid)

                # A clean, full crawl also earns the auto-post pass
                # (it runs once per user after the crawl loop).
                if active_uid:
                    auto_post_uids.add(active_uid)
                    if job_scope is not None:
                        scoped_seen[active_uid] = set(user_seen_vins)

            elif user_seen_vins and user_had_error:

                print(
                    f"[!] Stale pass skipped for {store_name}: crawl had errors."
                )

            _prod_tally_finish_user(active_uid, len(user_seen_vins))

            print(
                f"[✓] Completed crawl for {store_name}: {user_units_synced} units synced."
            )

            if active_uid in _due_deferred:
                _deferred_crawled[active_uid] = user_units_synced

        # Auto-post pass (location x condition filter): once per user
        # whose crawl was clean and complete. Fail-open inside.
        for _uid in auto_post_uids:
            _prod_tally_note_posts(
                _uid, _auto_post_filtered(_uid, only_vins=scoped_seen.get(_uid))
            )
            _prod_tally_restamp_finished(_uid)

        await browser.close()

    # Sync-summary tallies (production): one row per user who ran,
    # written only now that the run's real work is done. Fail-open
    # inside — reporting never disturbs the run's outcome.
    _flush_prod_sync_summaries()

    # CADENCE DEFERRAL PICKUP completion (2026-11-12): due deferred
    # jobs whose users this sweep actually crawled are now served —
    # mark them completed with the sweep's own count for that user.
    for _d_uid, _d_synced in _deferred_crawled.items():
        for _d_jid in _due_deferred.get(_d_uid, []):
            try:
                db.table("scrape_jobs").update({
                    "status": "completed",
                    "completed_at": datetime.now(timezone.utc).isoformat(),
                    "cars_synced": _d_synced,
                }).eq("id", _d_jid).eq("status", "pending").execute()
                print(
                    f"[✓] Deferred job {_d_jid} completed by sweep "
                    f"pickup for user {_d_uid[:8]}."
                )
            except Exception as e:
                print(f"[!] Deferred job {_d_jid} completion failed: {e}")

    if active_job_id and (target_uid or "").strip() in _helper_dws_skipped_uids:

        print(
            f"[*] Job {active_job_id} left pending for the helper "
            "(helper-served DWS — server skip)."
        )

    elif active_job_id:

        try:

            db.table("scrape_jobs").update({
                "status": "completed",
                "completed_at": datetime.now(
                    timezone.utc
                ).isoformat(),
                "cars_synced": total_synced_all
            }).eq(
                "id",
                active_job_id
            ).execute()

            print(
                f"[✓] Job {active_job_id} marked completed."
            )

        except Exception as e:

            print(
                f"[!] Could not update scrape job: {e}"
            )

    print(
        f"\n[✓] Global scraper run completed. Total units synced across all users: {total_synced_all}"
    )

# ==============================================================================
# ====================== SCRAPER ENTRYPOINT END ================================
# ==============================================================================

if __name__ == "__main__":
    asyncio.run(run_scraper())

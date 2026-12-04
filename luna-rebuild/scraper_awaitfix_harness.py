# =============================================================================
# scraper_awaitfix_harness.py — targeted verification for the awaiting_reel
# heterogeneous-key fix in scraper._auto_post_filtered (2026-12-04).
#
# The defect: queue rows were built per channel, but awaiting_reel was set
# ONLY on a marketplace row held for a reel. PostgREST fills a key that is
# present on only SOME rows of a bulk insert with an explicit null on the
# rest; awaiting_reel is NOT NULL, so one held car poisoned its whole
# 200-row chunk (23502) and the pass queued nothing.
#
# This harness drives the REAL pass with a fake db for a
# vin_reel_before_post=true + instagram-enabled user with two cars:
#   car A — no ready user video  -> marketplace row HELD (awaiting_reel True)
#   car B — ready user video     -> not held
# and asserts the captured insert batch carries awaiting_reel as a bool on
# EVERY row, with uniform key sets (the nullable reel_requested_at may ride
# only on the held marketplace row — that asymmetry is legal and untouched).
#
# Run against the FIXED scraper: ALL GREEN (exit 0).
# Run against pristine HEAD: FAILS (exit 1) — the defect in miniature.
#
# Run: python3 scraper_awaitfix_harness.py   (exit 0 = all green)
# =============================================================================

import os
import sys
import types

for _v in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY",
           "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"):
    os.environ.pop(_v, None)

_pw = types.ModuleType("playwright")
_api = types.ModuleType("playwright.async_api")
_api.async_playwright = None
_pw.async_api = _api
sys.modules.setdefault("playwright", _pw)
sys.modules.setdefault("playwright.async_api", _api)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scraper as S  # noqa: E402

UID = "awaitfix-harness-user"
VIN_A = "1HGBH41JXMN109186"   # held (no ready user video)
VIN_B = "2C3CDXBG8CH100002"   # not held (ready user video)

SETTINGS = {
    "auto_post_enabled": True,
    "auto_post_min_photos": 1,
    "auto_post_locations": [],
    "auto_post_conditions": [],
    "location_groups": [],
    "daily_post_limit": 20,
    "channel_instagram_enabled": True,
    "channel_tiktok_enabled": False,
    "channel_facebook_page_enabled": False,
    "allow_post_without_colors": False,
    "vin_reel_before_post": True,
    "billing_status": "active",
    "trial_model": None,
    "trial_ends_at": None,
}


def car(vin, stock, price, first_seen):
    return {
        "vin": vin,
        "year": 2024,
        "make": "Honda",
        "model": "Accord",
        "price": price,
        "condition": "Used",
        "color": "Blue",
        "interior_color": "Black",
        "status": "available",
        "location_name": "Test Lot",
        "stock_number": stock,
        "image_url": "https://example.com/photos/" + stock + ".jpg",
        "photos": [],
        "custom_photo_urls": [],
        "first_seen": first_seen,
        "is_manual": False,
    }


CARS = [
    car(VIN_A, "AWFIXA1", 25000, "2026-12-02T00:00:00+00:00"),
    car(VIN_B, "AWFIXB1", 26000, "2026-12-01T00:00:00+00:00"),
]


class Resp:
    def __init__(self, data):
        self.data = data


class FakeQuery:
    def __init__(self, db, table):
        self._db = db
        self._table = table
        self._mode = None
        self._cols = None
        self._payload = None

    def select(self, cols, *a, **k):
        self._mode = "select"
        self._cols = cols
        return self

    def insert(self, payload):
        self._mode = "insert"
        self._payload = payload
        return self

    def eq(self, *a, **k):
        return self

    def in_(self, *a, **k):
        return self

    def is_(self, *a, **k):
        return self

    def gte(self, *a, **k):
        return self

    def order(self, *a, **k):
        return self

    def range(self, *a, **k):
        return self

    def limit(self, *a, **k):
        return self

    def execute(self):
        if self._mode == "insert":
            self._db.captured.setdefault(self._table, []).append(self._payload)
            return Resp([])
        return Resp(self._db.answer(self._table, self._cols))


class FakeDB:
    def __init__(self):
        self.captured = {}

    def table(self, name):
        return FakeQuery(self, name)

    def answer(self, table, cols):
        if table == "user_settings":
            return [SETTINGS]
        if table == "user_vehicle_videos":
            return [{"vin": VIN_B}]
        if table == "scraped_inventory" and cols and "first_seen" in cols:
            return list(CARS)
        return []


FAILURES = []


def check(label, ok, detail=""):
    if ok:
        print("PASS " + label)
    else:
        print("FAIL " + label + (" — " + detail if detail else ""))
        FAILURES.append(label)


def main():
    fake = FakeDB()
    S.db = fake
    queued = S._auto_post_filtered(UID)
    check("pass queues both cars", queued == 2, f"queued={queued}")

    rows = []
    for payload in fake.captured.get("auto_posting_queue", []):
        if isinstance(payload, list):
            rows.extend(payload)
        else:
            rows.append(payload)
    check("batch has 4 rows (2 cars x marketplace+instagram)",
          len(rows) == 4, f"rows={len(rows)}")

    check("every row carries awaiting_reel",
          all("awaiting_reel" in r for r in rows),
          f"missing on {[ (r.get('vin'), r.get('target_channel')) for r in rows if 'awaiting_reel' not in r]}")
    check("every awaiting_reel value is a bool",
          all(type(r.get("awaiting_reel")) is bool for r in rows))
    key_sets = {frozenset(r.keys()) - {"reel_requested_at"} for r in rows}
    check("key sets uniform across the batch (modulo nullable reel_requested_at)",
          len(key_sets) == 1, f"distinct={len(key_sets)}")

    by_key = {(r["vin"], r["target_channel"]): r for r in rows}
    a_mp = by_key.get((VIN_A, "marketplace"), {})
    a_ig = by_key.get((VIN_A, "instagram"), {})
    b_mp = by_key.get((VIN_B, "marketplace"), {})
    b_ig = by_key.get((VIN_B, "instagram"), {})
    check("held car: marketplace row awaiting_reel is True",
          a_mp.get("awaiting_reel") is True)
    check("held car: marketplace row carries reel_requested_at",
          bool(a_mp.get("reel_requested_at")))
    check("held car: instagram row awaiting_reel is False",
          a_ig.get("awaiting_reel") is False)
    check("video car: marketplace row awaiting_reel is False",
          b_mp.get("awaiting_reel") is False)
    check("video car: instagram row awaiting_reel is False",
          b_ig.get("awaiting_reel") is False)

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURE(S)")
        return 1
    print("\nALL GREEN")
    return 0


if __name__ == "__main__":
    sys.exit(main())

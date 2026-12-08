-- Posted-as stock stamp (helper 2.1.198; Matthew, 2026-12-08).
-- Additive only: one nullable text column on
-- scraped_inventory. When a Marketplace post succeeds the
-- helper already stamps marketplace_posted_at /
-- marketplace_posted_price on the car's row; from 2.1.198
-- the same write also records marketplace_posted_stock —
-- the stock number the listing was posted under. Dealers
-- renumber cars after posting (2026-12-08: a Grand
-- Highlander posted as TTP1956 was renumbered to PFB6044,
-- and the delete flow, searching by the current number,
-- could not render the listing). The delete flow's search
-- chain tries the posted-as stock first, then the current
-- stock, then the VIN. Rows posted before 2.1.198 carry
-- NULL here and the chain simply skips that rung.
-- applyDeleted clears the stamp with the other two.

ALTER TABLE public.scraped_inventory
  ADD COLUMN IF NOT EXISTS marketplace_posted_stock text;

NOTIFY pgrst, 'reload schema';

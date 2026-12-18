-- Replace the fish-feed category with pigeon-feed mixes and place it first.
UPDATE categories
SET name_ar = 'خلطات الحمام',
    name_en = 'Pigeon Feed Mixes',
    sort_order = 0,
    is_active = 1,
    show_on_home = 1
WHERE id = 203;

-- Remove fish-specific subcategories.
DELETE FROM categories WHERE id IN (220, 221);

-- Keep the remaining active feed categories in their original order after it.
UPDATE categories
SET sort_order = sort_order + 1
WHERE parent_id IS NULL
  AND id BETWEEN 200 AND 206
  AND id <> 203;

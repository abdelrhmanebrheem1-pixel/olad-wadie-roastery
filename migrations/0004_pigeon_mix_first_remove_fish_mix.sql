-- Put the pigeon mix category first in the storefront and admin category list.
UPDATE categories
SET sort_order = 0
WHERE parent_id IS NULL AND TRIM(name_ar) = 'خلطة الحمام';

UPDATE categories
SET sort_order = sort_order + 1
WHERE parent_id IS NULL AND TRIM(name_ar) <> 'خلطة الحمام';

-- Remove the fish mix category and any nested subcategories without deleting products or order history.
WITH RECURSIVE fish_categories(id) AS (
  SELECT id FROM categories
  WHERE LOWER(TRIM(name_ar)) IN ('خلطة الأسماك', 'خلطة الاسماك')
  UNION ALL
  SELECT c.id FROM categories c
  JOIN fish_categories f ON c.parent_id = f.id
)
UPDATE products
SET category_id = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE category_id IN (SELECT id FROM fish_categories);

WITH RECURSIVE fish_categories(id) AS (
  SELECT id FROM categories
  WHERE LOWER(TRIM(name_ar)) IN ('خلطة الأسماك', 'خلطة الاسماك')
  UNION ALL
  SELECT c.id FROM categories c
  JOIN fish_categories f ON c.parent_id = f.id
)
DELETE FROM categories
WHERE id IN (SELECT id FROM fish_categories);

-- Rebrand catalog for Al Safi Feeds. Preserve historical orders and archived products.
UPDATE categories SET is_active = 0, show_on_home = 0;
UPDATE products SET is_active = 0, is_available = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE deleted_at IS NULL;

INSERT INTO categories (id,parent_id,name_ar,name_en,sort_order,is_active,show_on_home) VALUES
(200,NULL,'أعلاف المواشي','Livestock Feed',1,1,1),
(201,NULL,'أعلاف الدواجن','Poultry Feed',2,1,1),
(202,NULL,'أعلاف الأرانب','Rabbit Feed',3,1,1),
(203,NULL,'أعلاف الأسماك','Fish Feed',4,1,1),
(204,NULL,'خامات وحبوب','Feed Ingredients & Grains',5,1,1),
(205,NULL,'مركزات وإضافات','Concentrates & Additives',6,1,1),
(206,NULL,'مستلزمات المزارع','Farm Supplies',7,1,1);

INSERT INTO categories (id,parent_id,name_ar,name_en,sort_order,is_active,show_on_home) VALUES
(210,200,'أعلاف تسمين','Fattening Feed',1,1,0),
(211,200,'أعلاف حلاب','Dairy Feed',2,1,0),
(212,200,'أعلاف أغنام وماعز','Sheep & Goat Feed',3,1,0),
(213,200,'أعلاف عجول','Calf Feed',4,1,0),
(214,201,'أعلاف بادئ','Starter Feed',1,1,0),
(215,201,'أعلاف نامي','Grower Feed',2,1,0),
(216,201,'أعلاف ناهي','Finisher Feed',3,1,0),
(217,201,'أعلاف بياض','Layer Feed',4,1,0),
(218,202,'أعلاف أرانب تسمين','Rabbit Fattening Feed',1,1,0),
(219,202,'أعلاف أرانب أمهات','Breeder Rabbit Feed',2,1,0),
(220,203,'أعلاف أسماك طافية','Floating Fish Feed',1,1,0),
(221,203,'أعلاف أسماك غاطسة','Sinking Fish Feed',2,1,0),
(222,204,'ذرة صفراء','Yellow Corn',1,1,0),
(223,204,'صويا','Soybean Meal',2,1,0),
(224,204,'نخالة وردة','Wheat Bran',3,1,0),
(225,204,'حبوب ومكونات أخرى','Other Grains & Ingredients',4,1,0),
(226,205,'مركزات بروتين','Protein Concentrates',1,1,0),
(227,205,'فيتامينات وأملاح','Vitamins & Minerals',2,1,0),
(228,205,'إضافات أعلاف','Feed Additives',3,1,0),
(229,206,'أدوات ومستلزمات','Farm Equipment & Supplies',1,1,0);

INSERT INTO store_settings (key,value,updated_at) VALUES
('store_name','الصافي للأعلاف',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('store_name_en','AL SAFI FEEDS',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('store_description','الصافي للأعلاف — أعلاف المواشي والدواجن والأرانب والأسماك ومستلزمات المزارع بجودة موثوقة.',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('hero_title','الصافي للأعلاف.. جودة تثق بها',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('hero_description','نوفر أعلاف المواشي والدواجن والأرانب والأسماك ومستلزمات المزارع.',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('hero_cta_text','تسوّق الآن',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at;

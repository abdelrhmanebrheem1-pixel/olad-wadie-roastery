# محمصات أولاد وديع | OLAD WADIE ROASTERY

مشروع متجر إلكتروني عربي RTL مبني على React + Vite + TypeScript، وخادم Cloudflare Workers، وقاعدة بيانات Cloudflare D1. لا يستخدم Cloudflare R2.

## محتويات المشروع

- `src/`: واجهة المتجر، السلة، إتمام الطلب، ولوحة الإدارة.
- `src/lib/api.ts`: عميل API موحد مع دعم الجلسات وطلبات الإدارة.
- `worker/`: REST API الحالي، المصادقة، التسعير، الطلبات، المنتجات، الأقسام، المخزون، العروض، الإعدادات والإحصائيات.
- `migrations/`: مخطط D1 والبيانات الأولية.
- `public/`: manifest وservice worker وأيقونات PWA.
- `tests/`: اختبارات API الموجودة بالمشروع.

## متطلبات النشر

- Node.js 20 أو أحدث.
- حساب Cloudflare.
- GitHub repository.
- Cloudflare D1 database.
- Cloudflare Images اختياري لرفع الصور من لوحة التحكم (لا يوجد استخدام لـ R2).

## 1) إنشاء قاعدة D1 وربطها

من مجلد المشروع شغّل:

```bash
npm install
npx wrangler login
npx wrangler d1 create olad-wadie-db
```

انسخ `database_id` الذي يظهر من Cloudflare وضعه مكان `REPLACE_WITH_YOUR_D1_DATABASE_ID` في `wrangler.toml`.

ثم طبّق migrations على قاعدة Cloudflare:

```bash
npm run db:migrate:remote
```

ولقاعدة التطوير المحلية:

```bash
npm run db:migrate:local
```

## 2) إعداد أسرار المدير

أنشئ قيمة طويلة وعشوائية لاستخدامها مرة واحدة عند إنشاء أول مدير، ثم نفّذ:

```bash
npx wrangler secret put SETUP_TOKEN
```

أدخل الرمز السري. لا تضعه داخل GitHub أو داخل ملفات الواجهة. بعد النشر افتح `/admin` (أو اضغط لوحة التحكم) وأنشئ المدير باستخدام رمز الإعداد واسم مستخدم وكلمة مرور لا تقل عن 10 أحرف وتحتوي على حروف وأرقام.

بعد إنشاء أول مدير، احتفظ بكلمة المرور في مكان آمن. نقطة إنشاء المدير تصبح غير متاحة بعد وجود حساب مدير.

## 3) إعداد Cloudflare Images (اختياري لكنه مطلوب لميزة رفع الصور)

من لوحة Cloudflare Images أنشئ API Token بصلاحية إدارة الصور. ثم:

```bash
npx wrangler secret put CF_IMAGES_TOKEN
```

ضع Account ID في متغير `CF_IMAGES_ACCOUNT_ID` في `wrangler.toml`، وتأكد أن `CF_IMAGES_VARIANT` يطابق اسم الـ delivery variant المتاح في حسابك (القيمة الافتراضية `public`).

إذا لم يتم إعداد Cloudflare Images فلن يعمل رفع الملفات من لوحة الإدارة؛ يمكن استخدام روابط HTTPS للصور في حقول الصور حيثما توفر الحقل.

## 4) البناء والنشر

```bash
npm run build
npm run typecheck
npm test
npx wrangler deploy
```

بعد النشر افتح عنوان Worker المنشور. ملفات الواجهة تُبنى إلى `dist` ويخدمها Cloudflare Workers Assets، بينما مسارات `/api/*` تمر عبر Worker.

للنشر التلقائي من GitHub، أضف Repository Secrets باسم `CLOUDFLARE_API_TOKEN` و`CLOUDFLARE_ACCOUNT_ID` بعد إعداد `database_id` في `wrangler.toml`. ملف `.github/workflows/deploy.yml` يشغّل الاختبارات والفحص والبناء ثم يطبّق D1 migrations وينشر Worker. لا تفعّل النشر التلقائي قبل إنشاء قاعدة D1 ووضع معرّفها الصحيح.

## 5) التطوير المحلي

```bash
npm run dev:worker
```

وفي نافذة أخرى:

```bash
npm run dev
```

Vite يمرر `/api` إلى `http://localhost:8787` حسب إعداد `vite.config.ts`.

## GitHub

ارفع كل ملفات المشروع إلى مستودع GitHub. لا ترفع:

- `.dev.vars`
- أي API token أو كلمة مرور
- `node_modules/`
- `dist/`

يوجد `.gitignore` لهذه الملفات الحساسة أو الناتجة عن البناء.

## ملاحظات تشغيل مهمة

- الأسعار النهائية تُعاد حسابها داخل Worker ولا يتم الاعتماد على أسعار المتصفح.
- طلبات الشراء تحفظ في D1 وتخصم المخزون من الخادم.
- إلغاء الطلب يعالج استرجاع المخزون وفق سجل الحالة الموجود في Backend.
- حذف المنتج أرشفة منطقية للحفاظ على سجل الطلبات والمخزون.
- الإحصائيات تعتمد على بيانات D1 الحقيقية.
- لا توجد بيانات دخول افتراضية داخل المشروع.
- صور المنتجات والهيرو الاحترافية يجب رفعها من لوحة التحكم بعد إعداد Cloudflare Images، أو إدخال روابط HTTPS مباشرة.

## الاختبارات وحدود التحقق

الاختبارات الموجودة في `tests/` هي اختبارات Backend/API باستخدام محاكاة D1. لا تعتبر هذه الاختبارات إثباتاً لتشغيل واجهة المتجر أو النشر الحقيقي على حساب Cloudflare. يجب بعد ربط قاعدة D1 وإعداد الأسرار اختبار تسجيل الدخول، رفع الصور، الطلبات، تحديث المخزون، العرض على الهاتف، وPWA على النطاق المنشور.

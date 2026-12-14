# Runbook عملیاتی — Tillsammans API

> این فایل قرارداد عملیاتی سیگنال‌هایی است که سیستم همین حالا تولید می‌کند.
> همه‌ی اعداد از `backend/src/config.js` می‌آیند؛ تست `backend/test/runbook.test.mjs`
> هر عدد این فایل را با مقدار واقعی config مقایسه می‌کند و اگر کد و سند از هم دور
> شوند، fail می‌شود. برای تغییر آستانه، اول config (یا `.env`) را عوض کنید و بعد
> همین بلوک را به‌روز کنید.

## بلوک ماشین‌خوان (منبع: config.js)

<!-- thresholds:start -->
```
OUTBOX_INTERVAL_MS=60000
OUTBOX_BATCH_SIZE=20
OUTBOX_MAX_ATTEMPTS=5
OUTBOX_RETRY_BASE_MS=60000
OUTBOX_LAG_ALERT_SECONDS=120
OUTBOX_QUEUED_ALERT_COUNT=20
QUEUE_AGE_SLO_SECONDS=86400
OUTBOX_AGE_SLO_SECONDS=120
EXPIRY_SWEEP_INTERVAL_MS=3600000
EXPIRY_STALE_ALERT_SECONDS=7200
AUDIT_RETENTION_DAYS=365
AUDIT_RETENTION_INTERVAL_MS=86400000
SCHEDULER_TICK_MS=15000
SCHEDULER_LEASE_SECONDS=300
AD_ROLLUP_INTERVAL_MS=86400000
PARTITION_INTERVAL_MS=86400000
AD_PARTITION_MONTHS_AHEAD=3
AD_EVENT_RETENTION_DAYS=180
STATUS_RATE_MAX=30
STATUS_RATE_WINDOW=1 minute
GLOBAL_RATE_MAX=300
UPLOAD_RATE_MAX=30
UPLOAD_PUBLIC_RATE_MAX=20
AD_REPORT_RATE_MAX=60
AD_REPORT_EXPORT_RATE_MAX=30
AUTH_FORGOT_RATE_MAX=5
AUTH_RESET_RATE_MAX=10
AUTH_VERIFY_RATE_MAX=20
AUTH_STEP_UP_MINUTES=10
AUTH_MAX_LOCK_MINUTES=120
AUTH_PROGRESSIVE_DELAY_MS=100
AUTH_MAX_PROGRESSIVE_DELAY_MS=1200
AD_EVENT_DEDUP_WINDOW_MINUTES=30
AD_EVENT_DAILY_CAP_PER_CAMPAIGN=20000
REPORT_MAX_CONCURRENT=2
REPORT_QUEUE_TIMEOUT_MS=2000
REPORT_STATEMENT_TIMEOUT_MS=3000
REPORT_CACHE_TTL_MS=15000
METRICS_WINDOW_MINUTES=5
METRICS_SECURITY_BURST_PER_IP=20
METRICS_RATE_LIMIT_ALERT_PER_WINDOW=200
METRICS_LATENCY_ALERT_MS=1000
METRICS_LATENCY_ALERT_MIN_SAMPLES=100
```
<!-- thresholds:end -->

`OUTBOX_LAG_ALERT_SECONDS` و `OUTBOX_AGE_SLO_SECONDS` هر دو دو برابر
`OUTBOX_INTERVAL_MS` هستند و `EXPIRY_STALE_ALERT_SECONDS` = دو برابر
`EXPIRY_SWEEP_INTERVAL_MS`؛ بقیه مقدار خام config‌اند.

## سیگنال‌ها، آستانه و اقدام

### ۱) سلامت سرویس (`GET /api/health/live`, `/api/health/ready`)
- **معنا:** `live` فقط یعنی پروسه زنده است (به دیتابیس دست نمی‌زند). `ready` یعنی
  دیتابیس در دسترس است و عمق صف/بک‌لاگ را برمی‌گرداند.
- **آستانه:** `ready` باید `status: "ok"` و `db.status: "up"` بدهد. کد ۵۰۳ با
  `status: "degraded"` یعنی وابستگی در دسترس نیست؛ خودِ ۵۰۳ خطا نیست، سیگنال است.
- **اقدام:** اگر `live` سالم و `ready` خراب است → اتصال دیتابیس/شبکه را بررسی کنید
  (`DATABASE_URL`، پورت، ظرفیت pool). اگر هر دو خراب‌اند → پروسه/استقرار.
- **هشدار:** دو شکست متوالی `ready` (یعنی ~۲ دقیقه با scrape هر دقیقه) صفحه‌بندی کند.

### ۲) بک‌لاگ صف اعلان (`outbox.queued`, `outbox.oldestQueuedLagSeconds`, `outbox.failed`)
- **معنا:** `queued` ردیف‌های منتظر ارسال، `oldestQueuedLagSeconds` عمر قدیمی‌ترین
  ردیف در انتظار، `failed` ردیف‌هایی که به سقف تلاش رسیده‌اند.
- **آستانه:** هشدار وقتی `oldestQueuedLagSeconds >= OUTBOX_LAG_ALERT_SECONDS` (120)
  یا `queued >= OUTBOX_QUEUED_ALERT_COUNT` (20، یعنی یک batch کامل) یا `failed > 0`.
- **اقدام:** `failed` پایدار معمولاً خطای transport است؛ `last_error` را در جدول
  ببینید (ایمیل/توکن ماسک شده‌اند). تا وصل‌شدن transport واقعی، مقدار پیش‌فرض
  `OUTBOX_TRANSPORT=log` است و ارسال واقعی انجام نمی‌شود؛ پس backlog غیرصفر یعنی
  dispatcher اجرا نمی‌شود یا transport خطا می‌دهد. با `attempts` و `next_attempt_at`
  می‌توانید backoff را ببینید؛ retry دستی = برگرداندن `status` به `queued`.

### ۳) تازگی sweep انقضا (`expire_stale_listings`)
- **معنا:** هر `EXPIRY_SWEEP_INTERVAL_MS` (۳۶۰۰۰۰۰ms) لاگ
  `expire_stale_listings sweep finished` با `expiredJobs/expiredClassifieds` می‌آید.
- **آستانه:** اگر از آخرین اجرا بیشتر از `EXPIRY_STALE_ALERT_SECONDS` (7200s) گذشته
  باشد، sweep مرده است (پروسه بالا نیست یا interval پاک شده).
- **اقدام:** لاگ سرور را برای خطای `expiry sweep failed` بگردید؛ اگر خطای DB است با
  `ready` تطبیق دهید. اجرای دستی: `npm run db:migrate` نه — تابع SQL را از psql
  (`SELECT * FROM expire_stale_listings();`) یا ری‌استارت سرویس اجرا کنید.

### ۴) نگهداشت تاریخچه (`runAuditRetention`)
- **معنا:** روزانه (`AUDIT_RETENTION_INTERVAL_MS=86400000`) لاگ
  `admin audit retention finished` با `{removed, retainDays}` می‌آید؛
  `retainDays` باید `AUDIT_RETENTION_DAYS` (365) باشد.
- **آستانه:** نبودِ این لاگ برای بیش از دو دوره (۴۸ ساعت) یعنی job اجرا نشده؛
  خطای `audit retention failed` در لاگ یعنی مشکل DB/دسترسی.
- **اقدام:** وجود `purge_admin_audit_log(interval)` را چک کنید
  (`SELECT purge_admin_audit_log(interval '365 days');` در محیط غیرتولیدی).
  توجه: این job حذف می‌کند و آرشیو ندارد؛ قبل از کاهش `AUDIT_RETENTION_DAYS`
  خروجی لازم را بگیرید.

### ۵) زمان‌بندی پایدار و چرخه عمر پارتیشن‌ها (`scheduled_jobs`, `ad_event_partitions`)
- **معنا:** همه کارهای دوره‌ای از جدول `scheduled_jobs` اجرا می‌شوند؛ هر ردیف
  `next_run_at`، `last_status`، `last_duration_ms`، `last_error` و `locked_until` دارد.
  lease جلوی اجرای هم‌زمان دو نمونه را می‌گیرد و ری‌استارت، اجرای ازدست‌رفته را جبران می‌کند.
  `ad_event_partitions` پارتیشن ماه‌های آینده را می‌سازد و ماه‌های قدیمی‌تر از
  `AD_EVENT_RETENTION_DAYS` (۱۸۰) را حذف می‌کند؛ ماهی که رویداد دارد ولی rollup نشده
  حذف نمی‌شود و در `skippedUnrolled` گزارش می‌شود.
- **آستانه:** `last_status = failed` یا `last_finished_at` قدیمی‌تر از دو دوره
  (`AD_ROLLUP_INTERVAL_MS` / `PARTITION_INTERVAL_MS` = ۲۴ ساعت → ۴۸ ساعت) یعنی
  `SCHEDULER_TICK_MS` (۱۵ ثانیه) اجرا نمی‌شود یا DB/job خراب است. `locked_until`
  در گذشته یعنی اجرای قبلی وسط کار مرده و در tick بعدی با `failed` بازیابی می‌شود.
- **اقدام:** `GET /api/admin/maintenance` (نقش admin) وضعیت jobها و پارتیشن‌ها را
  برمی‌گرداند. خطای پایدار → `last_error` را بخوانید؛ نبودِ پارتیشن ماه جاری →
  `SELECT ensure_ad_event_partitions(3);`. ماه در `skippedUnrolled` → اول
  `npm run db:rollup -- --days=7` و بعد job را دوباره اجرا کنید؛ هرگز پارتیشن را
  دستی قبل از rollup حذف نکنید.

### ۶) سقف نرخ (`429 rate_limited`)
- **معنا:** هر ۴۲۹ برای یک مسیر یعنی همان IP از سقف رد شده؛ برای مسیر وضعیت،
  توکن bearer است و ۴۲۹ یعنی کسی (یا اسکریپتی) در حال شمارش است.
- **آستانه‌ها:** سراسری `GLOBAL_RATE_MAX=300` در دقیقه برای هر IP؛ روی مسیرهای
  حساس/هزینه‌بر سقف جداگانه هم هست:

| مسیر | سقف پیش‌فرض |
|---|---|
| همه‌ی مسیرها، کاربر وارد‌شده | ۳۰۰ در دقیقه (`RATE_LIMIT_MAX`) |
| همه‌ی مسیرها، ترافیک ناشناس (به‌ازای IP) | ۳۰۰۰ در دقیقه (`RATE_LIMIT_ANON_MAX`) — یک IP مشترک CGNAT موبایل صدها کاربر دارد |
| اثبات روی Postgres واقعی | `node --test test/rateLimitPostgres.test.mjs` (بلوک، هم‌زمانی دو نمونه، انقضا/purge، سقف دو لایه) |
| `POST /api/auth/signup` | ۵ در ۱۵ دقیقه (`AUTH_SIGNUP_RATE_*`) |
| `POST /api/auth/login` | ۱۰ در ۱۵ دقیقه (`AUTH_LOGIN_RATE_*`) + قفل بر اساس ایمیل (`login_throttles`) مستقل از IP، با تأخیر تدریجی |
| `POST /api/auth/2fa/verify` | ۱۲ در ۱۵ دقیقه (`AUTH_2FA_RATE_*`) |
| `POST /api/auth/2fa/setup\|enable\|disable` | همان ۱۲ در ۱۵ دقیقه (هر مسیر جدا) |
| `POST /api/ad-requests` | ۱۰ در ۱۰ دقیقه |
| `GET /api/ad-requests/status/:token` و وضعیت آگهی‌ها | ۳۰ در دقیقه (`STATUS_RATE_*`) |
| `POST /api/classifieds` و `POST /api/jobs` | ۵ در ۱۰ دقیقه |
| `POST /api/ads/impressions\|clicks` | ۱۲۰ در دقیقه (هر مسیر جدا) |
| `POST /api/media/ad-requests/images` | ۲۰ در ۱۰ دقیقه (`UPLOAD_PUBLIC_RATE_*`) |
| `POST /api/admin/ad-images` و `business-images` | ۳۰ در ۱۰ دقیقه (`UPLOAD_RATE_*`) |
| `GET /api/admin/reports/ads` | ۶۰ در دقیقه (`AD_REPORT_RATE_*`) |
| `GET /api/admin/reports/ads/export.csv` | ۳۰ در دقیقه (`AD_REPORT_EXPORT_RATE_*`) |
| گزارش‌ها (هم‌زمانی) | `REPORT_MAX_CONCURRENT` (پیش‌فرض ۲)؛ بیشتر از آن تا `REPORT_QUEUE_TIMEOUT_MS` صف و بعد ۵۰۳ `report_busy` |
| `POST /api/auth/forgot-password` | ۵ در ۱۵ دقیقه (`AUTH_FORGOT_RATE_*`) |
| `POST /api/auth/reset-password` | ۱۰ در ۱۵ دقیقه (`AUTH_RESET_RATE_*`) |
| `POST /api/auth/verify-email\|resend-verification` | ۲۰ در ۱۵ دقیقه (`AUTH_VERIFY_RATE_*`) |

هر مسیر سقف مستقل خودش را دارد (کلید = شناسه کاربر، وگرنه IP)؛ خرج‌شدن سهمیه‌ی یک مسیر سهمیه‌ی
مسیر دیگر را کم نمی‌کند. اعداد از `config.rateLimits` می‌آیند.
- **کلید و پروکسی:** برای درخواست‌های وارد‌شده کلید از شناسه کاربر ساخته می‌شود،
  وگرنه از IP (IPv6 روی /64 گروه می‌شود). IP فقط وقتی از `X-Forwarded-For` خوانده
  می‌شود که `TRUST_PROXY` فهرست پروکسی‌های مورد اعتماد را بدهد؛ `TRUST_PROXY=true`
  با پیام صریح سرور را بالا نمی‌آورد، چون هر IP جعلی سقف را دور می‌زند.
- **شمارنده:** پیش‌فرض `RATE_LIMIT_STORE=memory` است: شمارنده در حافظه‌ی همان
  پروسه. با چند نمونه API سقف واقعی N برابر می‌شود و ری‌استارت شمارنده را صفر
  می‌کند؛ برای استقرار چندنمونه `RATE_LIMIT_STORE=postgres` بگذارید (جدول
  `rate_limit_counters` + پاک‌سازی روزانه با job `rate_limit_purge`). در این حالت
  قطعی کوتاه DB سقف را رد نمی‌کند تا کل API ۵۰۰ نشود؛ پس بعد از رفع قطعی،
  شمارنده‌ها از نو شروع می‌شوند.
- **نوشتن در DB با بلوک:** در حالت postgres هر درخواست upsert نمی‌زند. اولین
  درخواستِ هر کلید در هر پنجره یک بلوک `RATE_LIMIT_CHUNK` (پیش‌فرض ۲۰) رزرو
  می‌کند (`hits += chunk`) و بقیه‌ی درخواست‌های همان کلید از حافظه‌ی همان پروسه
  شمرده می‌شوند؛ یعنی یک نوشتن به‌ازای ۲۰ درخواست و هیچ نوشتنی برای کلاینتی که
  در حال ۴۲۹ خوردن است. رزرو هر کلید **single-flight** است: درخواست‌های هم‌زمان
  یک کلید منتظر همان یک رزرو می‌مانند، وگرنه هر درخواست هم‌زمان بلوک خودش را
  می‌گرفت و زیر بار انفجاری نوشتن دوباره یک‌به‌ازای درخواست می‌شد. بلوک از سقف
  مسیر بزرگ‌تر نمی‌شود (`chunk = min(chunk, max)`)، پس سقف‌های تنگ دقیق می‌مانند.
  بهایش تا `RATE_LIMIT_CHUNK-1` شمارش اضافه **به‌ازای هر نمونه** است: با R نمونه
  سقف تا `R×(chunk-1)` درخواست زودتر بسته می‌شود، ولی هرگز دور زده نمی‌شود.
  عددی که در `hits` ذخیره می‌شود مجموع رزروهاست، نه تعداد درخواست‌ها.
- **اقدام:** اگر ۴۲۹ پایدار از یک IP است، در reverse proxy بلاک/چالش کنید. ۴۲۹
  نباید با ۵۰۰ قاطی شود: بدنه `{code:"rate_limited"}` است و stack ندارد.

### ۷) SLO سن صف و هشدار (`GET /api/health/slo`)
- **معنا:** سن قدیمی‌ترین کار «در انتظار اقدام تیم» در سه صف: `adRequests`
  (`ad_requests.status='pending'`)، `listings` (آگهی‌های `pending_review` متفرقه/کاری)
  و `outbox` (اعلان‌های `queued`). `needs_info` چون منتظر پاسخ کاربر است در این SLO
  شمرده نمی‌شود. همان مقادیر در بلوک `slo` پاسخ `ready` هم می‌آیند.
- **آستانه:** برای هر صف `oldestAgeSeconds >= targetSeconds` (برابری هم نقض است).
  هدف صف‌های بازبینی `QUEUE_AGE_SLO_SECONDS` (پیش‌فرض ۸۶۴۰۰s = ۲۴ ساعت) و هدف
  outbox `OUTBOX_AGE_SLO_SECONDS` (پیش‌فرض ۱۲۰s = دو برابر interval) است. صف خالی
  (`oldestAgeSeconds = null`) هشدار نمی‌دهد.
- **پاسخ:** `GET /api/health/slo` با ۲۰۰ و `status: "ok"` یعنی هیچ alert فعالی نیست؛
  ۵۰۳ با `status: "alert"` یعنی حداقل یک صف از SLO عبور کرده و `alerts` شامل
  `code`، `queue`، `severity`، `oldestAgeSeconds` و `targetSeconds` است. اگر دیتابیس
  در دسترس نباشد پاسخ ۵۰۳ با `status: "unknown"` و کد `slo_unavailable` است.
- **هشدار:** این مسیر را مانیتور/uptime (هر دقیقه) بزنید و روی هر پاسخ غیر-۲۰۰
  صفحه‌بندی کنید؛ بدنه‌ی پاسخ مستقیماً متن هشدار را می‌دهد. از این مسیر به‌عنوان
  readiness یا probe کوبرنتیز استفاده نکنید: صف قدیمی نباید pod را ری‌استارت کند.
  برعکس، `ready` حتی با SLO شکسته ۲۰۰ می‌ماند و فقط بلوک `slo` را نشان می‌دهد.
- **اقدام:** کد `outbox_queue_age_slo` → dispatcher/transport را طبق بند ۲ بررسی کنید.
  کد `ad_request_queue_age_slo` یا `listing_queue_age_slo` → ظرفیت/نوبت بازبینی تیم
  را ببینید و قدیمی‌ترین ردیف‌ها را از پنل یا کوئری زیر پیدا کنید:
  `SELECT id, created_at FROM ad_requests WHERE status='pending' ORDER BY created_at LIMIT 5;`
  `SELECT 'classified' AS kind, id, created_at FROM classified_ads WHERE status='pending_review'
   UNION ALL SELECT 'job', id, created_at FROM job_ads WHERE status='pending_review'
   ORDER BY created_at LIMIT 5;`
  اگر هشدار بعد از تخلیه صف باقی ماند، مقدار `QUEUE_AGE_SLO_SECONDS` را با سیاست
  واقعی تیم تطبیق دهید (تغییر هدف فقط با تصمیم محصول؛ نه برای خاموش‌کردن هشدار).

### ۸) پشتیبان‌گیری، بازیابی و رازها

**پشتیبان روزانه:**

```bash
cd backend
BACKUP_ENCRYPTION_KEY_FILE=/etc/tillsamans/backup.key npm run db:backup
# یا برای بازه/مقصد دیگر:
npm run db:backup -- --out=/mnt/backups --retention-days=30 --min-keep=5
```

- پشتیبان با `pg_dump --format=custom` ساخته می‌شود، بلافاصله با
  `pg_restore --list` بررسی می‌شود و اگر `schema_migrations` نداشته باشد دور انداخته
  می‌شود. کنارش `manifest.json` (هش sha256، نسخه محصول، وضعیت رمزنگاری) و
  `.sha256` نوشته می‌شود.
- در `NODE_ENV=production` بدون `BACKUP_ENCRYPTION_KEY_FILE` اجرا نمی‌شود (مگر با
  `BACKUP_ALLOW_PLAINTEXT=1` که باید یک تصمیم مکتوب باشد). رمزنگاری AES-256-GCM با
  کلید مشتق‌شده از scrypt است؛ عبارت عبور **فقط** از فایل خوانده می‌شود.
- رمز اتصال دیتابیس در argv نمی‌رود؛ `pg_dump`/`pg_restore` با `PGPASSWORD`،
  `PGHOST`، `PGUSER` و … اجرا می‌شوند تا `ps` برای کاربران دیگر آن را نشان ندهد.
  پیام خطای ابزارها هم قبل از چاپ ماسک می‌شود.
- نگهداشت پیش‌فرض: حذف نسخه‌های قدیمی‌تر از `BACKUP_RETENTION_DAYS` (۱۴ روز) ولی
  همیشه نگه‌داشتن `BACKUP_MIN_KEEP` (۳) نسخه آخر. فایل‌های خارج از الگوی
  `tillsamans-*` هرگز حذف نمی‌شوند.
- پشتیبان را از سرور جدا و در محل دیگری نگه دارید؛ همان دیسک یعنی یک خرابی دیسک
  هم دیتابیس و هم پشتیبان را می‌برد.

**تمرین بازیابی (هفتگی/قبل از هر تغییر بزرگ):**

```bash
cd backend
BACKUP_ENCRYPTION_KEY_FILE=/etc/tillsamans/backup.key \
  npm run db:restore-drill -- --from=/mnt/backups/tillsamans-....dump.enc
```

- هش manifest/`.sha256` قبل از هر کاری بررسی می‌شود؛ دست‌کاری فایل یا کلید غلط
  باعث توقف با خطای رمزگشایی/هش می‌شود. بعد فایل در دیتابیس موقت بازیابی و
  شمارش جدول‌های کلیدی بررسی می‌شود و دیتابیس موقت در `finally` حذف می‌شود.
- اگر `--from` ندهید، همان تمرین قبلی است: dump تازه از دیتابیس جاری گرفته و
  بازیابی می‌شود (این تمرین، مسیر پشتیبان ذخیره‌شده و کلید را نمی‌سنجد).
- کلید را جدا از پشتیبان نگه دارید (مثلاً secret manager). اگر کلید در همان
  سرور/پوشه باشد، رمزنگاری در برابر نفوذ به سرور کمکی نمی‌کند.
- **تصاویر آپلودی هم پشتیبان می‌شوند:** هر پشتیبان یک آرشیو
  `tillsamans-<db>-<stamp>.uploads.tar.gz` (و `.sha256`) کنار dump دارد و
  خلاصه‌اش در فیلد `uploads` فایل manifest است. بازیابی دستی:
  `tar -xzf <archive>.uploads.tar.gz -C <UPLOAD_DIR>` (اگر رمزدار است، ابتدا با
  همان کلید باز کنید). پشتیبان فقط-دیتابیس یعنی از دست رفتن تصاویر در بازیابی.
- **پاک‌سازی تصاویر بی‌ارجاع:** job `upload_gc` هر `UPLOAD_GC_INTERVAL_MS`
  (پیش‌فرض ۶ ساعت) فایل‌های UUID را با ارجاع‌های دیتابیس (`ad_requests`،
  `ad_creatives`، `companies.logo_url`، `news_articles.cover_image_url`،
  `classified_ad_images`) مقایسه می‌کند و فقط فایل‌های بی‌ارجاعِ قدیمی‌تر از
  `UPLOAD_GC_MIN_AGE_HOURS` را در هر اجرا حداکثر `UPLOAD_GC_MAX_DELETES` تا پاک
  می‌کند. هر ستون تازه که URL تصویر نگه می‌دارد باید به همین فهرست اضافه شود.
- **هشدار دیسک:** `ready` بلوک `disk` (`status`/`usedPercent`/`freeBytes`) دارد و
  عبور از `UPLOAD_DISK_ALERT_PERCENT` (پیش‌فرض ۹۰٪) در `GET /api/health/slo`
  هشدار `disk_space_low` می‌دهد؛ پر شدن دیسک = قطع نوشتن و آپلود.

**رازها:**

- `.env` واقعی، کلید خصوصی و dump هرگز commit نمی‌شوند؛ `node scripts/check-secrets.mjs`
  (در CI و `ci:local`) فایل‌های tracked و فایل‌های تازه ignore‌نشده، محتوای آن‌ها و
  قواعد ignore را بررسی می‌کند (پس خطا پیش از کامیت دیده می‌شود). URLهای تست
  `postgres:postgres@127.0.0.1`/`tills:tills@127.0.0.1` و رمزهای بدیهی نمونه
  (`pass`، `super-secret`) مجازند.
- در production استارتاپ با رمز پیش‌فرض DB، `APP_ORIGIN`/`ADMIN_ORIGIN` غیر HTTPS یا
  `COOKIE_SECURE=false` متوقف می‌شود؛ پیام، نام متغیر را می‌گوید و مقدار را نه.
- لاگ‌ها کوکی، `Authorization`، `Set-Cookie`، رمز/کد 2FA و توکن مسیر
  `/status/:token` را ماسک می‌کنند. خطاهای DB هم قبل از ذخیره/چاپ، رمز URL را
  حذف می‌کنند.
- **وابستگی‌ها:** job `dependency-audit` در GitHub هر سه اپ را با
  `npm run check:deps` (`npm audit` فقط روی وابستگی‌های runtime) می‌سنجد و
  high/critical را merge-block می‌کند. این مرحله به شبکه نیاز دارد، پس در
  `ci:local` نیست؛ محلی با `npm run check:deps` اجرا کنید. رفع: به‌روزرسانی
  وابستگی، یا استثنای مکتوب در CHANGELOG — خاموش‌کردن گارد بی‌تصمیم مجاز نیست.

### ۹) متریک و scrape (`GET /api/metrics`)
- **معنا:** شمارنده‌ی درخواست‌ها (`tillsamans_http_requests_total` به تفکیک مسیر/متد/کد)،
  هیستوگرام تأخیر، `tillsamans_rate_limited_total`/`tillsamans_rate_limited_window`،
  `tillsamans_latency_p95_ms`، `tillsamans_build_info` و وضعیت pool دیتابیس. برچسب
  مسیر الگوی route است، نه URL خام (شناسه/توکن در برچسب نمی‌آید).
- **دسترسی:** بدون `METRICS_TOKEN` مسیر ۴۰۴ است؛ با توکن اشتباه ۴۰۱. scrape با
  هدر `Authorization: Bearer <token>` یا `X-Metrics-Token`. توکن در URL نگذارید
  (در لاگ پروکسی می‌ماند).
- **هشدارها:** همان مسیر `/api/health/slo` علاوه بر صف‌ها، `rate_limited_burst`
  (پیش‌فرض ۲۰۰ پاسخ ۴۲۹ در `METRICS_WINDOW_MINUTES`) و `latency_p95_high` (p95 بالای
  `METRICS_LATENCY_ALERT_MS` روی حداقل `METRICS_LATENCY_ALERT_MIN_SAMPLES` نمونه) هم می‌دهد.
- **محدودیت:** شمارنده‌ها در حافظه‌ی پروسه‌اند و با ری‌استارت/بین نمونه‌ها یکی
  نمی‌شوند؛ برای رقم دقیق چندنمونه‌ای، scrape هر نمونه جداگانه و جمع بزنید.

### ۱۰) سخت‌سازی پنل (2FA اجباری و تأیید مجدد)
- **۲FA اجباری:** با `AUTH_REQUIRE_PRIVILEGED_2FA=true` (در production پیش‌فرض
  روشن) نقش admin/moderator تا وقتی 2FA فعال نکرده به مسیری از `/api/admin`
  دسترسی ندارد و پاسخ `403 {code:"two_factor_enrollment_required"}` است.
  مسیرهای `/api/auth/2fa/setup|enable|status` باز می‌مانند تا کاربر بتواند از
  همان نشست 2FA را کامل کند (فرمش در صفحه «تیم و امنیت» پنل است).
- **تأیید مجدد (step-up):** تغییر نقش/وضعیت عضو (`PATCH /api/admin/team/:id`)
  و خروجی CSV گزارش بدون پنجره‌ی تأیید `403 {code:"step_up_required"}` می‌گیرند.
  پنل فرم رمز + کد را نشان می‌دهد و `POST /api/auth/step-up` پنجره‌ای
  `AUTH_STEP_UP_MINUTES` (پیش‌فرض ۱۰) روی همان نشست باز می‌کند؛ بعد از انقضا
  همان فرم دوباره می‌آید. این پنجره جایگزین نشست نیست و خروجی/تغییر را بلافاصله
  اجرا می‌کند.
- **اقدام:** اگر پنل برای مدیران «۲FA لازم است» نشان داد، ابتدا 2FA همان حساب
  را فعال کنید؛ بعد نقش/خروجی را دوباره امتحان کنید. برای عملیات حساس، کاربر
  باید کد تازه داشته باشد — پشتیبانی تلفنی رمز را عوض نمی‌کند.

### ۱۱) لایه‌های ضد CSRF
- **SameSite=Lax** روی کوکی نشست + **allowlist مبدأ** (`ALLOWED_ORIGINS`) برای
  درخواست‌های تغییردهنده.
- **`Sec-Fetch-Site`:** درخواست تغییردهنده‌ای که مرورگر آن را `cross-site`
  علامت بزند با `403 {code:"cross_site_blocked"}` رد می‌شود. این هدر را صفحه‌ی
  سایت دیگر نمی‌تواند جعل کند.
- **توکن double-submit:** کوکی خواندنی `tillsamans_csrf` (بدون HttpOnly،
  SameSite=Lax، ۱۲ ساعت) در پاسخ‌های API صادر می‌شود؛ پنل همان مقدار را در
  هدر `X-CSRF-Token` می‌فرستد و `/api/admin` برای mutation مرورگری، هدر
  ناهمخوان را با `403 {code:"csrf_token_invalid"}` رد می‌کند. اگر پنل این خطا
  را داد، صفحه را دوباره بارگذاری کنید (خروجی معمولاً کلید/کوکی تازه می‌دهد).
- کلاینت‌های غیرمرورگر (سرویس‌ها، curl، تست‌ها) این هدر را ندارند و از این
  لایه معاف‌اند؛ آن‌ها کوکی قربانی را در مرورگر دیگری نمی‌فرستند.

### ۱۲) یکپارچگی رویداد تبلیغ
- نمایش/کلیک بدون احراز هویت از `POST /api/ads/impressions|clicks` ثبت می‌شود؛
  گزارش مدیر مبنای تصمیم تجاری است، پس قابل آلوده‌سازی نبودن مهم است.
- **dedupe پنجره‌ای:** کلید `hash(IP + آگهی + جایگاه + نوع)` در جدول
  `ad_event_dedupe` برای `AD_EVENT_DEDUP_WINDOW_MINUTES` (پیش‌فرض ۳۰) نگه داشته
  می‌شود؛ ارسال تکراری همان بازدید یک ردیف است و پاسخ
  `{ ok:true, recorded:false, deduped:true }` می‌گیرد.
- **سقف روزانه کمپین:** بالای `AD_EVENT_DAILY_CAP_PER_CAMPAIGN` (پیش‌فرض ۲۰۰۰۰)
  رویدادی در یک روز ذخیره نمی‌شود و پاسخ `{ ok:true, recorded:false,
  suppressed:"daily_cap" }` است.
- **ناهنجاری:** هر رویداد رد‌شده در `ad_event_integrity(campaign_id, day)`
  شمرده می‌شود (ستون‌های `deduped`/`capped`) و در متریک
  `tillsamans_ad_events_suppressed_total{reason}` دیده می‌شود. رشد ناگهانی
  `capped` یعنی یا کمپین واقعاً پرمخاطب است یا کسی در حال باد کردن شمارنده‌ها.
  مشاهده: `SELECT * FROM ad_event_integrity ORDER BY day DESC LIMIT 20;`
- کلیدهای منقضی با job `ad_event_dedupe_purge` پاک می‌شوند؛ ردیف قدیمی
  نیازی به پاک‌سازی دستی ندارد.

### ۱۳) tamper-evidence و هشدار رویداد امنیتی
- **زنجیره‌ی hash audit:** هر ردیف `admin_audit_log` ستون‌های `prev_hash` و
  `chain_hash` دارد (تریگر، سریال با advisory lock). هر تغییری در ردیف یا
  جابه‌جایی آن، `SELECT audit_chain_broken_count();` را غیرصفر می‌کند (۰ = سالم).
  job روزانه `audit_chain_check` این عدد را در متریک
  `tillsamans_audit_chain_broken` و هشدار critical `audit_chain_broken` می‌گذارد.
  اگر غیرصفر شد: ردیف را دستی درست نکنید؛ ابتدا از DB بکاپ بگیرید و از آخرین
  بکاپ سالم مقایسه کنید — یعنی احتمالاً کسی با دسترسی DB تاریخچه را عوض کرده.
- پاک‌سازی دوره‌ای audit (نگهداشت) زنجیره را نمی‌شکند؛ ردیف اول باقی‌مانده
  anchor است و بقیه نسبت به آن بررسی می‌شوند.
- **هشدار کاوش امنیتی:** هر پاسخ ۴۰۱/۴۰۳/۴۲۹ به‌تفکیک **hash** IP شمرده می‌شود
  (IP خام نه در متریک می‌رود نه در لاگ). اگر یک منبع در پنجره به
  `METRICS_SECURITY_BURST_PER_IP` (پیش‌فرض ۲۰) برسد، `/api/health/slo` هشدار
  `security_probe_burst` می‌دهد و `tillsamans_security_ip_bursts{ip_hash=...}`
  دیده می‌شود. IP خام فقط از روی تطبیق با لاگ دسترسی (که خودش هم نباید IP خام
  داشته باشد) یا آمار nginx قابل تشخیص است.

## تفسیر سریع

| سیگنال | آستانه | اقدام |
|---|---|---|
| `ready` ناسالم | ۲ شکست متوالی | اتصال DB/pool را بررسی کن |
| `alerts[].code=rate_limited_burst` | ۲۰۰ پاسخ ۴۲۹ در ۵ دقیقه | اسپم/brute force؛ در proxy بلاک و سقف مسیر را بازبینی کن |
| `alerts[].code=latency_p95_high` | p95 > ۱۰۰۰ms روی ≥۱۰۰ نمونه | pool/کوئری سنگین را ببین؛ کش یا timeout گزارش را تنظیم کن |
| `alerts[].code=disk_space_low` | مصرف دیسک ≥ ۹۰٪ | فضا آزاد/پاک‌سازی و آرشیو آپلود را اجرا کن |
| `outbox.oldestQueuedLagSeconds` | ۱۲۰s | dispatcher/transport را بررسی کن |
| `outbox.queued` | ۲۰ | یک batch کامل گیر کرده است |
| `outbox.failed` | > ۰ | `last_error` را بخوان، transport را درست کن |
| `/api/health/slo` | ۵۰۳ (alert فعال) | کد alert را بخوان؛ صف/تیم یا dispatcher را بررسی کن |
| `slo.queues.adRequests` / `listings` | `QUEUE_AGE_SLO_SECONDS` | قدیمی‌ترین pending را از صف خارج کن |
| `slo.queues.outbox` | `OUTBOX_AGE_SLO_SECONDS` | dispatcher/transport را بررسی کن |
| آخرین sweep انقضا | ۷۲۰۰s | سرویس/interval را بررسی کن |
| اجرای retention | ۴۸ ساعت | migration و DB را بررسی کن |
| `scheduled_jobs.last_status` | `failed` | `last_error` را بخوان؛ DB/tick را بررسی کن |
| `ad_event_partitions` | پارتیشن ماه جاری نباشد | `ensure_ad_event_partitions(3)` |
| ۴۲۹ روی پیگیری عمومی | ۳۰/دقیقه/IP | شمارش توکن؛ محدودسازی IP |
| پشتیبان/بازیابی | بدون پشتیبان تازه ۲۴ ساعت یا شکست drill | `db:backup` و `db:restore-drill --from=…` را اجرا کن |
| راز commit‌شده | خروج ۱ از `check:secrets` | فایل را از ایندکس بردار، کلید را چرخش بده، تاریخچه را پاک کن |

import { copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { config } from '../src/config.js'
import { closePool, pool } from '../src/db/pool.js'
import { writeEagerVariants } from '../src/lib/imageVariants.js'

// محتوای نمونه فقط برای محیط توسعه: db/demo-content.sql را اجرا می‌کند.
// این فایل در db:setup نیست؛ هیچ محتوایی در تولید از این مسیر نمی‌آید.

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// کاور خبر ویژهٔ صفحهٔ اصلی: فایل تصویر در مخزن نگه داشته می‌شود (db/seed-media)
// و اینجا با نام ثابت در پوشهٔ media کپی می‌شود. نام ثابت است تا URL داخل
// demo-content.sql همیشه همان باشد و اجرای دوبارهٔ db:demo چیز تازه نسازد.
const FEATURED_COVER_SOURCE = path.join(projectRoot, 'db', 'seed-media', 'demo-featured-news.jpg')
const FEATURED_COVER_FILE = 'd3a0b3e1-4f2f-4f6e-9f0a-8f0f0f0f0d3a.jpg'

await mkdir(config.uploads.dir, { recursive: true })
const coverTarget = path.join(config.uploads.dir, FEATURED_COVER_FILE)
const existing = await stat(coverTarget).catch(() => null)
if (!existing?.isFile()) {
  await copyFile(FEATURED_COVER_SOURCE, coverTarget)
  console.log('✓ کاور نمونه در media کپی شد:', FEATURED_COVER_FILE)
}

const coverBuffer = await readFile(coverTarget)
const coverMeta = await sharp(coverBuffer).metadata()
if (coverMeta.width) {
  const variants = await writeEagerVariants(coverBuffer, FEATURED_COVER_FILE, coverMeta.width)
  if (variants.length) {
    console.log(`✓ ${variants.length} نسخهٔ WebP/AVIF برای کاور نمونه ساخته شد`)
  }
}

const sql = await readFile(path.join(projectRoot, 'db', 'demo-content.sql'), 'utf8')
await pool.query(sql)

const { rows } = await pool.query(`
  SELECT (SELECT count(*) FROM news_articles WHERE status = 'published') AS news,
         (SELECT count(*) FROM active_job_ads)                         AS jobs,
         (SELECT count(*) FROM active_classified_ads)                  AS classifieds,
         (SELECT count(*) FROM active_ad_creatives)                    AS creatives
`)

const counts = rows[0]
console.log('✓ محتوای نمونه اجرا شد:', counts)
await closePool()

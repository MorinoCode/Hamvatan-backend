// چک هم‌خوانی جایگاه‌های تبلیغاتی بین سه منبع حقیقت:
//   ۱) دیتابیس (`ad_placements`) — همان چیزی که API و پنل از آن می‌خوانند
//   ۲) `frontend/src/constants/adPlacements.ts` — اسلات‌های واقعی سایت
//   ۳) `adminpanel/src/constants/ads.ts` — نگاشت قالب‌های مجاز در پنل
//
// هدف: جایگاهی که در پنل قابل انتخاب است باید در سایت `<AdSlot>` واقعی داشته
// باشد؛ وگرنه آگهی ذخیره می‌شود ولی هرگز دیده نمی‌شود.
//
// حالت `--static` به دیتابیس نیاز ندارد و به‌طور خودکار داخل `typecheck` و `build`
// پنل اجرا می‌شود (بدون هیچ گام دستی). بررسی دیتابیس با دستور دستی است:
//
//   cd backend && npm run check:placements
//   cd adminpanel && npm run check:placements   # فقط ثابت‌ها + اسلات‌ها
//
// مسیر همه فایل‌ها نسبت به محل همین فایل محاسبه می‌شود، پس اجرا از هر cwd و
// جابه‌جا شدن پوشه‌های پروژه (در همان ساختار) آن را نمی‌شکند.
import { access } from 'node:fs/promises'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const staticOnly = process.argv.includes('--static')
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const projectRoot = path.resolve(repoRoot, '..')
const frontendSrc = path.join(projectRoot, 'frontend', 'src')
const frontendConstants = path.join(frontendSrc, 'constants', 'adPlacements.ts')
const panelConstants = path.join(projectRoot, 'adminpanel', 'src', 'constants', 'ads.ts')

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

const problems = new Set()
const fail = (message) => problems.add(message)

/** خواندن فایل با پیام فارسی؛ خطای IO نباید در حالت static بی‌صدا رد شود. */
async function readText(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    throw new Error(`خواندن \`${path.relative(projectRoot, file)}\` ممکن نشد: ${error.message}`)
  }
}

/** `PLACEMENT = { GLOBAL_TOP: 'global-top', ... }` → Map<constName, code> */
function parsePlacementConstants(source) {
  const start = source.indexOf('export const PLACEMENT')
  const end = source.indexOf('export type AdPlacement')
  if (start === -1 || end === -1) {
    throw new Error('بلوک `export const PLACEMENT` در `frontend/src/constants/adPlacements.ts` پیدا نشد.')
  }
  const byConst = new Map()
  for (const match of source.slice(start, end).matchAll(/(\w+):\s*'([a-z0-9-]+)'/g)) {
    byConst.set(match[1], match[2])
  }
  if (!byConst.size) throw new Error('هیچ جایگاهی داخل `PLACEMENT` پیدا نشد.')
  return byConst
}

/** `AD_PLACEMENTS` → Map<code, Set<formats>> */
function parseSitePlacements(source, constToCode) {
  const start = source.indexOf('export const AD_PLACEMENTS')
  const end = source.indexOf('export function getPlacementMeta')
  if (start === -1 || end === -1) {
    throw new Error('بلوک `AD_PLACEMENTS` در `frontend/src/constants/adPlacements.ts` پیدا نشد.')
  }
  const result = new Map()
  for (const match of source.slice(start, end).matchAll(/\[PLACEMENT\.(\w+)\]:\s*\{([^}]*)\}/g)) {
    const code = constToCode.get(match[1])
    if (!code) {
      fail(`\`PLACEMENT.${match[1]}\` در AD_PLACEMENTS هست ولی در PLACEMENT تعریف نشده است.`)
      continue
    }
    const formats = [...match[2].matchAll(/AD_TYPE\.(\w+)/g)].map((item) => item[1])
    result.set(code, new Set(formats))
  }
  return result
}

/** `AD_PLACEMENT_FORMATS` در پنل → Map<code, Set<formats>> */
function parsePanelPlacements(source) {
  const start = source.indexOf('AD_PLACEMENT_FORMATS')
  const end = source.indexOf('function placementAccepts')
  if (start === -1 || end === -1) {
    throw new Error('بلوک `AD_PLACEMENT_FORMATS` در `adminpanel/src/constants/ads.ts` پیدا نشد.')
  }
  const result = new Map()
  for (const match of source.slice(start, end).matchAll(/'([a-z0-9-]+)':\s*\[([^\]]*)\]/g)) {
    const formats = [...match[2].matchAll(/AD_TYPE\.(\w+)/g)].map((item) => item[1])
    result.set(match[1], new Set(formats))
  }
  return result
}

/**
 * کامنت‌ها را با فاصله جایگزین می‌کند (شماره خط حفظ می‌شود) تا نمونه‌های
 * کامنت‌شده `<AdSlot ...>` به‌اشتباه «اسلات واقعی» حساب نشوند.
 */
function stripComments(source) {
  const blank = (block) => block.replace(/[^\n]/g, ' ')
  return source.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/\/\/[^\n]*/g, blank)
}

/**
 * فایل‌های تست اسلات را عمداً با جایگاه‌های نامعتبر/رشته‌ای رندر می‌کنند
 * (`placement={"unknown-place" as never}`) تا حالت‌های مرزی را بسنجند؛ آن‌ها
 * نقطهٔ رندر واقعی سایت نیستند، پس در قاعدهٔ «هر جایگاه باید اسلات واقعی داشته
 * باشد» شمرده نمی‌شوند و نباید چک را قرمز کنند (مثل کامنت‌های حذف‌شده).
 */
function isTestFile(file) {
  const relative = path.relative(frontendSrc, file).replaceAll('\\', '/')
  return relative.startsWith('test/') || /\.test\.tsx$/.test(relative)
}

async function listTsxFiles(directory, seen = new Set()) {
  const real = path.resolve(directory)
  if (seen.has(real)) return []
  seen.add(real)
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      files.push(...(await listTsxFiles(fullPath, seen)))
    } else if (entry.name.endsWith('.tsx')) {
      files.push(fullPath)
    }
  }
  return files
}

/** همه‌ی `<AdSlot placement={PLACEMENT.X} />`ها → Map<constName, file:line[]> */
async function findRenderedSlots() {
  const slots = new Map()
  const add = (constName, location) =>
    slots.set(constName, [...(slots.get(constName) ?? []), location])

  let files
  try {
    files = await listTsxFiles(frontendSrc)
  } catch (error) {
    throw new Error(`پیمایش \`frontend/src\` ممکن نشد: ${error.message}`)
  }

  for (const file of files) {
    if (isTestFile(file)) continue
    const location = path.relative(projectRoot, file).replaceAll('\\', '/')
    const source = stripComments(await readText(file))

    for (const match of source.matchAll(/<AdSlot\b([^>]*)>/g)) {
      const line = source.slice(0, match.index).split('\n').length
      const attribute = match[1].match(/placement=\{([^}]*)\}/)

      if (!attribute) {
        fail(`\`<AdSlot>\` بدون \`placement\` در ${location}:${line} — جایگاه قابل بررسی خودکار نیست.`)
        continue
      }

      const expression = attribute[1].trim()
      const constant = expression.match(/^PLACEMENT\.(\w+)$/)
      if (!constant) {
        fail(
          `\`<AdSlot placement={${expression}}>\` در ${location}:${line} مقدار غیرمستقیم دارد؛ ` +
            'برای اینکه این چک بتواند اسلات را واقعی بداند، از `placement={PLACEMENT.X}` استفاده کنید.',
        )
        continue
      }
      add(constant[1], `${location}:${line}`)
    }
  }
  return slots
}

function compareFormatSets(code, siteFormats, panelFormats) {
  const site = [...siteFormats].sort().join(', ')
  const panel = [...panelFormats].sort().join(', ')
  if (site !== panel) {
    fail(`قالب‌های مجاز «${code}» یکسان نیست (سایت: ${site || '—'} / پنل: ${panel || '—'}).`)
  }
}

/** enum دیتابیس → اسلاگ API؛ همان قرارداد frontend/src/constants/adPlacements.ts */
const DB_TYPE_SLUG = {
  banner: 'banner',
  sponsored_card: 'sponsored-card',
  text_link: 'text-link',
}

/** enum[] سفارشی ممکن است از pg به‌صورت رشته `{banner,text_link}` بیاید. */
function normalizeDbTypes(value) {
  if (Array.isArray(value)) return value
  return String(value ?? '')
    .replace(/^\{|\}$/g, '')
    .split(',')
    .map((item) => item.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

// پارسرهای سایت/پنل نام ثابت (`AD_TYPE.BANNER`) را نگه می‌دارند؛ برای مقایسه با
// دیتابیس به اسلاگ واقعی تبدیل می‌شوند.
const AD_TYPE_SLUG = {
  BANNER: 'banner',
  SPONSORED_CARD: 'sponsored-card',
  TEXT_LINK: 'text-link',
}

function compareDbFormats(code, siteFormats, dbFormats) {
  const site = [...siteFormats]
    .map((format) => AD_TYPE_SLUG[format] ?? format)
    .sort()
    .join(', ')
  const db = [...dbFormats].sort().join(', ')
  if (site !== db) {
    fail(
      `قالب‌های مجاز «${code}» بین سایت و دیتابیس یکسان نیست ` +
        `(سایت: ${site || '—'} / دیتابیس: ${db || '—'}).`,
    )
  }
}

async function run() {
  let sitePlacements = null
  const hasFrontend = await exists(frontendConstants)
  const hasPanel = await exists(panelConstants)

  if (hasFrontend && hasPanel) {
    const [siteSource, panelSource] = await Promise.all([
      readText(frontendConstants),
      readText(panelConstants),
    ])

    const constToCode = parsePlacementConstants(siteSource)
    sitePlacements = parseSitePlacements(siteSource, constToCode)
    const panelPlacements = parsePanelPlacements(panelSource)
    const renderedSlots = await findRenderedSlots()

    // ۱) هر جایگاه سایت باید متای AD_PLACEMENTS و یک AdSlot واقعی داشته باشد.
    for (const [constName, code] of constToCode) {
      const siteFormats = sitePlacements.get(code)
      if (!siteFormats) {
        fail(`جایگاه «${code}» در PLACEMENT هست ولی متای AD_PLACEMENTS ندارد.`)
      } else if (!siteFormats.size) {
        fail(`جایگاه «${code}» در سایت هیچ قالب مجازی ندارد؛ AdSlot همه آگهی‌ها را فیلتر می‌کند.`)
      }
      if (!renderedSlots.has(constName)) {
        fail(
          `جایگاه «${code}» هیچ \`<AdSlot placement={PLACEMENT.${constName}} />\` در سایت ندارد؛ ` +
            'در پنل قابل انتخاب است ولی هرگز دیده نمی‌شود.',
        )
      }
    }

    // ۲) AdSlot نباید به ثابت تعریف‌نشده یا جایگاه ثبت‌نشده اشاره کند.
    for (const [constName, locations] of renderedSlots) {
      const code = constToCode.get(constName)
      if (!code) {
        fail(`\`<AdSlot placement={PLACEMENT.${constName}} />\` در ${locations.join(', ')} به ثابتی اشاره می‌کند که در PLACEMENT نیست.`)
      } else if (!sitePlacements.has(code)) {
        fail(`جایگاه «${code}» اسلات دارد ولی متای AD_PLACEMENTS ندارد (${locations.join(', ')}).`)
      }
    }

    // ۳) پنل و سایت باید دقیقاً همان مجموعه و همان فرمت‌ها را داشته باشند.
    for (const [code, siteFormats] of sitePlacements) {
      const panelFormats = panelPlacements.get(code)
      if (!panelFormats) {
        fail(`جایگاه «${code}» در سایت/دیتابیس هست ولی در نگاشت پنل نیست (هشدار قالب در فرم کار نمی‌کند).`)
        continue
      }
      compareFormatSets(code, siteFormats, panelFormats)
    }
    for (const code of panelPlacements.keys()) {
      if (!sitePlacements.has(code)) {
        fail(`جایگاه «${code}» در نگاشت پنل هست ولی در سایت تعریف نشده است.`)
      }
    }
  } else {
    console.log('ℹ مخازن frontend/adminpanel در کنار backend نیستند؛ بررسی متقابل فایل‌های ثابت رد شد.')
  }

  // ۴) دیتابیس؛ منبعی که API و فهرست جایگاه‌های پنل از آن می‌آید.
  if (staticOnly) return

  let closePool = async () => {}
  try {
    const poolModule = await import('../src/db/pool.js')
    closePool = poolModule.closePool
    const { rows } = await poolModule.query(
      'SELECT code, is_active, allowed_types FROM ad_placements ORDER BY id',
    )
    const dbCodes = new Set(rows.map((row) => row.code))

    // گارد رجیستری تصویر: هر (جایگاه، قالب تصویردار) باید قاعده نسبت/ابعاد
    // داشته باشد؛ وگرنه سرور در تأیید/ذخیره fail-closed می‌شود و ردیف تازه
    // بدون قاعده می‌ماند. این همان جدولی است که پنل هشدار را از آن می‌سازد.
    const { rows: missingImageRules } = await poolModule.query(
      `SELECT p.code, t.type
         FROM ad_placements p
         CROSS JOIN LATERAL unnest(p.allowed_types) AS t(type)
        WHERE t.type IN ('banner', 'sponsored_card')
          AND NOT EXISTS (
            SELECT 1 FROM ad_placement_image_rules r
             WHERE r.placement_id = p.id AND r.type = t.type
          )`,
    )
    for (const missing of missingImageRules) {
      fail(
        `جایگاه «${missing.code}» برای قالب «${missing.type}» قاعدهٔ تصویر ندارد؛ ` +
          'سرور تأیید/ذخیره را رد می‌کند. migration 046 را اجرا کنید.',
      )
    }

    for (const row of rows) {
      if (!row.is_active) {
        fail(`جایگاه «${row.code}» در دیتابیس غیرفعال است؛ پنل آن را نشان می‌دهد ولی API سرو نمی‌کند.`)
      }
      if (!sitePlacements) continue
      if (!sitePlacements.has(row.code)) {
        fail(`جایگاه «${row.code}» در دیتابیس هست ولی در ثابت‌های سایت نیست (API جواب می‌دهد، سایت رندر نمی‌کند).`)
        continue
      }

      // ستون allowed_types منبع حقیقت بررسی سرور است؛ اگر با سایت/پنل فرق کند،
      // یا آگهی سازگار رد می‌شود یا آگهی ناسازگار منتشر می‌شود.
      const dbFormats = new Set(
        normalizeDbTypes(row.allowed_types).map((type) => DB_TYPE_SLUG[type] ?? type),
      )
      compareDbFormats(row.code, sitePlacements.get(row.code), dbFormats)
    }
    if (sitePlacements) {
      for (const code of sitePlacements.keys()) {
        if (!dbCodes.has(code)) {
          fail(`جایگاه «${code}» در سایت تعریف شده ولی در جدول ad_placements نیست (API پاسخ ۴۰۴ می‌دهد).`)
        }
      }
    }

    if (!problems.size) {
      console.log(`✓ ${dbCodes.size} جایگاه در دیتابیس، سایت و پنل هم‌خوان‌اند (کد و قالب‌های مجاز) و همه اسلات واقعی دارند:`)
      console.log(`  ${[...dbCodes].join(', ')}`)
    }
  } catch (error) {
    fail(
      `اتصال/خواندن دیتابیس ممکن نشد (${error.message}). ` +
        'برای بررسی فقط ثابت‌ها: npm run check:placements -- --static',
    )
  } finally {
    await closePool()
  }
}

try {
  await run()
} catch (error) {
  fail(error.message)
}

if (problems.size) {
  console.error(`✗ ${problems.size} ناهم‌خوانی جایگاه پیدا شد:`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exitCode = 1
} else if (staticOnly) {
  console.log('✓ ثابت‌های سایت و پنل هم‌خوان‌اند و هر جایگاه در سایت اسلات واقعی دارد.')
}

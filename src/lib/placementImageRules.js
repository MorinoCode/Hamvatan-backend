import { HttpError } from './httpError.js'
import { creativeTypeDb, creativeTypeSlug } from './placements.js'

/**
 * قواعد تصویر هر جایگاه — تنها منبع: جدول `ad_placement_image_rules`.
 *
 * پنل همین ردیف‌ها را از API جایگاه‌ها می‌گیرد و هشدار پیش از تأیید را از آن
 * می‌سازد؛ سرور هم در تأیید درخواست و ساخت/ذخیرهٔ آگهی همان را اعمال می‌کند.
 * هیچ نسبت/حداقلی در کد تکرار نمی‌شود.
 *
 * فقط قالب‌هایی که تصویر رندر می‌کنند گیت می‌شوند؛ لینک متنی تصویر ندارد.
 */
const IMAGE_CREATIVE_TYPES = new Set(['banner', 'sponsored_card'])

/** ردیف‌های قواعد را به Map<placementId, Record<slug, rule>> تبدیل می‌کند. */
export function mapPlacementImageRules(rows) {
  const byPlacement = new Map()
  for (const row of rows) {
    let rules = byPlacement.get(Number(row.placement_id))
    if (!rules) {
      rules = {}
      byPlacement.set(Number(row.placement_id), rules)
    }
    rules[creativeTypeSlug(row.type)] = {
      aspectRatio: Number(row.aspect_ratio),
      minWidth: Number(row.min_width),
      minHeight: Number(row.min_height),
      tolerance: Number(row.tolerance),
    }
  }
  return byPlacement
}

export async function loadPlacementImageRules(client, placementIds) {
  if (!placementIds.length) return new Map()
  const { rows } = await client.query(
    `SELECT placement_id, type, aspect_ratio, min_width, min_height, tolerance
       FROM ad_placement_image_rules
      WHERE placement_id = ANY($1::smallint[])`,
    [placementIds],
  )
  return mapPlacementImageRules(rows)
}

export function formatImageRatio(value) {
  // دو رقم اعشار ثابت تا پیام سرور و هشدار پنل یک شکل باشد (3.00:1، 1.78:1).
  return `${Number(value).toFixed(2)}:1`
}

/**
 * پیام مشخص برای یک جایگاه، یا null اگر تصویر با قاعده می‌خواند.
 * ابعاد صفر/خالی اینجا گزارش نمی‌شود؛ assertCreativeConsistent قبلاً خطای
 * «عرض و ارتفاع را وارد کنید» می‌دهد.
 */
export function imageRuleFailure(placement, rule, creative) {
  if (!rule) return null
  const width = Number(creative.imageWidth ?? 0)
  const height = Number(creative.imageHeight ?? 0)
  if (!width || !height) return null

  const problems = []
  const actualRatio = width / height
  const deviation = Math.abs(actualRatio - rule.aspectRatio) / rule.aspectRatio
  if (deviation > rule.tolerance) {
    problems.push(
      `نسبت تصویر ${formatImageRatio(actualRatio)} است و باید ${formatImageRatio(rule.aspectRatio)} باشد (اختلاف مجاز ${Math.round(rule.tolerance * 100)}٪)`,
    )
  }
  if (width < rule.minWidth || height < rule.minHeight) {
    problems.push(
      `ابعاد ${width}×${height} کمتر از حداقل ${rule.minWidth}×${rule.minHeight} است`,
    )
  }
  if (!problems.length) return null

  return `تصویر «${placement.label_fa ?? placement.code}» (${placement.code}) با قواعد این جایگاه نمی‌خواند: ${problems.join('؛ ')}. اندازه تصویر ${width}×${height} است.`
}

/**
 * گیت تصویر برای یک قالب و مجموعه‌جایگاه‌های انتخابی؛ خطای ۴۲۲ با فیلد
 * imageUrl می‌دهد که پنل همان را زیر فیلد تصویر نشان می‌دهد.
 *
 * اگر جایگاه تصویرپذیری قاعده نداشته باشد، fail-closed است تا افزودن جایگاه
 * تازه بدون قاعده، بی‌صدا از گیت رد نشود.
 */
export function assertCreativeImageFits(placements, rulesByPlacement, type, creative) {
  if (!creative.imageUrl) return
  const slug = creativeTypeSlug(type)
  const dbType = creativeTypeDb(type)
  if (!IMAGE_CREATIVE_TYPES.has(dbType)) return

  const failures = []
  for (const placement of placements) {
    const rule = rulesByPlacement.get(Number(placement.id))?.[slug]
    if (!rule) {
      failures.push(
        `قاعده تصویر «${placement.label_fa ?? placement.code}» (${placement.code}) برای قالب ${slug} ثبت نشده است؛ تا ثبت قاعده در دیتابیس، این آگهی قابل تأیید نیست.`,
      )
      continue
    }
    const failure = imageRuleFailure(placement, rule, creative)
    if (failure) failures.push(failure)
  }

  if (failures.length) {
    const message = failures.join(' ')
    throw new HttpError(422, message, {
      code: 'image_rule_failed',
      fields: { imageUrl: message },
    })
  }
}

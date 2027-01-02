import { config } from '../config.js'

const REASON_LABELS = {
  incomplete: 'اطلاعات ناقص',
  incompatible: 'ناسازگاری با جایگاه انتخابی',
  prohibited: 'محتوای غیرمجاز',
  duplicate: 'درخواست تکراری',
  other: 'سایر',
}

function statusUrl(token) {
  return `${config.appOrigin}/advertise/status/${encodeURIComponent(String(token))}`
}

function alertUrl(token) {
  return `${config.appOrigin}/alerts/${encodeURIComponent(String(token ?? ''))}`
}

function listingStatusUrl(kind, token) {
  const segment = kind === 'job' ? 'job' : 'classified'
  return `${config.appOrigin}/post-ad/status/${segment}/${encodeURIComponent(String(token))}`
}

export const SENSITIVE_TEMPLATES = [
  'password_reset',
  'email_verification',
  'saved_alert_welcome',
  'saved_alert',
  'manage_link',
  'listing_expiring_soon',
]

function tokenUrl(path, token) {
  return `${config.appOrigin}${path}?token=${encodeURIComponent(String(token ?? ''))}`
}

function singleLine(value, fallback = '') {
  const cleaned = String(value ?? '').replace(/[\r\n\0]+/g, ' ').trim()
  return cleaned || fallback
}

function titleOf(payload) {
  return singleLine(typeof payload?.title === 'string' ? payload.title : '', 'درخواست تبلیغ شما')
}

export function renderNotification({ template, payload }) {
  const data = payload && typeof payload === 'object' ? payload : {}

  if (template === 'request_approved') {
    return {
      subject: `درخواست تبلیغ تأیید شد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `درخواست تبلیغ «${titleOf(data)}» تأیید شد و آگهی شما در سایت نمایش داده می‌شود.`,
        'برای دیدن وضعیت و جزئیات، از لینک پیگیری زیر استفاده کنید:',
        statusUrl(data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'request_rejected') {
    const reason = REASON_LABELS[data.reason] ?? 'مشخص نشده'
    const note =
      typeof data.note === 'string' && data.note.trim()
        ? data.note.trim()
        : 'یادداشت بیشتری ثبت نشده است.'
    return {
      subject: `درخواست تبلیغ تأیید نشد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `متأسفانه درخواست تبلیغ «${titleOf(data)}» تأیید نشد.`,
        `دلیل: ${reason}`,
        `توضیح بازبین: ${note}`,
        'می‌توانید پس از اصلاح، درخواست تازه‌ای ثبت کنید.',
        statusUrl(data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'request_needs_info') {
    const note =
      typeof data.note === 'string' && data.note.trim()
        ? data.note.trim()
        : 'لطفاً جزئیات درخواست را کامل کنید.'
    return {
      subject: `درخواست تبلیغ به اطلاعات بیشتری نیاز دارد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `برای بررسی درخواست تبلیغ «${titleOf(data)}» به اطلاعات بیشتری نیاز داریم.`,
        `یادداشت بازبین: ${note}`,
        'پس از تکمیل اطلاعات، وضعیت درخواست را از لینک زیر پیگیری کنید:',
        statusUrl(data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'password_reset') {
    return {
      subject: 'بازیابی رمز عبور Hamvatan.se',
      text: [
        'سلام،',
        'برای تعیین رمز تازه از لینک زیر استفاده کنید. این لینک فقط یک بار کار می‌کند و زودی منقضی می‌شود.',
        tokenUrl('/reset-password', data.token),
        'اگر این درخواست را شما نداده‌اید، این ایمیل را نادیده بگیرید؛ رمز فعلی شما تغییر نمی‌کند.',
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'email_verification') {
    return {
      subject: 'تأیید ایمیل حساب Hamvatan.se',
      text: [
        'سلام،',
        'برای تأیید مالکیت این ایمیل، از لینک زیر استفاده کنید. این لینک فقط یک بار کار می‌کند.',
        tokenUrl('/verify-email', data.token),
        'اگر حساب نساخته‌اید، این ایمیل را نادیده بگیرید.',
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'listing_approved') {
    return {
      subject: `آگهی شما تأیید و منتشر شد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `آگهی «${titleOf(data)}» تأیید شد و در سایت منتشر شد.`,
        'برای دیدن وضعیت، از لینک پیگیری زیر استفاده کنید:',
        listingStatusUrl(data.kind, data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'listing_rejected') {
    const reason = REASON_LABELS[data.reason] ?? 'مشخص نشده'
    const note =
      typeof data.note === 'string' && data.note.trim()
        ? data.note.trim()
        : 'یادداشت بیشتری ثبت نشده است.'
    return {
      subject: `آگهی شما تأیید نشد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `متأسفانه آگهی «${titleOf(data)}» تأیید نشد.`,
        `دلیل: ${reason}`,
        `توضیح بازبین: ${note}`,
        'می‌توانید پس از اصلاح، آگهی تازه‌ای ثبت کنید:',
        listingStatusUrl(data.kind, data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'saved_alert_welcome') {
    const filterLabel = singleLine(data.filterLabel, 'آگهی تازه')
    return {
      subject: `هشدار جست‌وجو فعال شد — ${filterLabel}`,
      text: [
        'سلام،',
        `هشدار جست‌وجوی شما ثبت شد: ${filterLabel}.`,
        'از این به بعد وقتی آگهی تازه‌ای با همین فیلترها منتشر شود، حداکثر یک ایمیل دوره‌ای می‌فرستیم.',
        'مدیریت یا لغو این هشدار:',
        alertUrl(data.token),
        '',
        'اگر این درخواست را شما نداده‌اید، از همین لینک لغو کنید؛ تا آن موقع ایمیلی نمی‌فرستیم.',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'saved_alert') {
    const items = Array.isArray(data.items) ? data.items : []
    if (!items.length) return null
    const more = data.hasMore ? '+' : ''
    const subjectLabel = singleLine(data.filterLabel, 'هشدار جست‌وجو')
    const bodyLabel = singleLine(data.filterLabel, 'جست‌وجوی شما')
    return {
      subject: `${items.length}${more} آگهی تازه — ${subjectLabel}`,
      text: [
        'سلام،',
        `آگهی‌های تازه‌ای که با هشدار «${bodyLabel}» جورند:`,
        '',
        ...items.map((item) => `- ${item.title}\n  ${item.url}`),
        ...(data.hasMore
          ? ['', 'آگهی‌های بیشتری هم منتشر شده؛ فهرست کامل را در سایت ببینید.']
          : []),
        '',
        'مدیریت یا لغو این هشدار:',
        alertUrl(data.token),
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'manage_link') {
    const manageUrl = singleLine(data.manageUrl)
    if (!manageUrl) return null
    return {
      subject: 'لینک مدیریت آگهی شما در Hamvatan.se',
      text: [
        'سلام،',
        'درخواست دریافت لینک مدیریت آگهی شما ثبت شد. از لینک زیر می‌توانید آگهی خود را ویرایش، تمدید یا ببندید:',
        manageUrl,
        '',
        'این لینک محرمانه و دارای محدودیت زمانی است؛ آن را با دیگران به اشتراک نگذارید.',
        'اگر این درخواست را شما نداده‌اید، این ایمیل را نادیده بگیرید.',
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'listing_expiring_soon') {
    const title = singleLine(data.title, 'آگهی شما')
    const kind = data.kind === 'job' ? 'job' : 'classified'
    const kindLabel = kind === 'job' ? 'آگهی کاری' : 'آگهی متفرقه'
    const manageLine = data.publicToken
      ? listingStatusUrl(kind, data.publicToken)
      : `${config.appOrigin}/account?tab=listings`
    return {
      subject: `یادآوری: ${kindLabel} شما تا چند روز دیگر منقضی می‌شود — ${title}`,
      text: [
        'سلام،',
        `${kindLabel} «${title}» به‌زودی منقضی می‌شود و از نمایش عمومی کنار می‌رود.`,
        'اگر همچنان مایل به نمایش آگهی هستید، با یک کلیک آن را ۳۰ روز دیگر تمدید کنید:',
        manageLine,
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'ad_request_overdue') {
    const hours = Number(data.ageHours ?? 0)
    return {
      subject: `درخواست تبلیغ بیش از ۴۸ ساعت بی‌پاسخ مانده — ${titleOf(data)}`,
      text: [
        'درخواست تبلیغ زیر از صف بازبینی عبور نکرده است:',
        `برند: ${singleLine(data.advertiserName, 'نامشخص')}`,
        `عنوان: ${titleOf(data)}`,
        `زمان انتظار: ${Number.isFinite(hours) ? hours : 0} ساعت`,
        '',
        'لطفاً در پنل مدیریت، تب «درخواست‌های آگهی» را بررسی کنید.',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  return null
}

import { config } from '../config.js'

// واگذاری عادلانه: «کم‌بارترین عضو فعال تیم که هنوز ظرفیت دارد» انتخاب می‌شود.
// تساوی با شناسه کوچک‌تر شکسته می‌شود تا نتیجه قطعی باشد؛ بعد از هر واگذاری
// شمارنده همان عضو یکی بالا می‌رود و نوبت به نفر بعدی می‌رسد (round-robin عملی).

/** ردیف دیتابیس (snake_case) → قرارداد پنل؛ فیلدهای ظرفیت همیشه حاضرند. */
export function toAssignee(row, capacity = config.team.assignmentCapacity) {
  const openAssigned = Number(row.open_assigned ?? 0)
  return {
    id: String(row.id),
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    openAssigned,
    capacity,
    atCapacity: openAssigned >= capacity,
    remaining: Math.max(0, capacity - openAssigned),
  }
}

/**
 * کم‌بارترین عضو با ظرفیت باقی‌مانده. ورودی همان ردیف‌های SQL است
 * (`id`, `open_assigned`)؛ خروجی null یعنی ظرفیت همه پر است.
 */
export function pickLeastLoadedAssignee(rows, capacity = config.team.assignmentCapacity) {
  let chosen = null

  for (const row of rows) {
    const openAssigned = Number(row.open_assigned ?? 0)
    if (openAssigned >= capacity) continue

    if (
      !chosen ||
      openAssigned < Number(chosen.open_assigned ?? 0) ||
      (openAssigned === Number(chosen.open_assigned ?? 0) && Number(row.id) < Number(chosen.id))
    ) {
      chosen = row
    }
  }

  return chosen
}

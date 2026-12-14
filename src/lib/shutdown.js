// خاموشی تدریجی سرور: اولین سیگنال کارها را متوقف می‌کند و سیگنال‌های بعدی
// (مثلاً Ctrl+C دوباره) نادیده گرفته می‌شوند تا scheduler/app دو بار بسته نشوند.
// exit تزریق‌پذیر است تا همین منطق بدون خروج از پروسهٔ تست قابل بررسی باشد.
export function createShutdown({
  app,
  scheduler,
  closePool,
  exit = (code) => process.exit(code),
  log = console,
}) {
  let shuttingDown = false

  return async function shutdown(signal) {
    if (shuttingDown) return
    shuttingDown = true
    log.info?.({ signal }, 'shutdown')
    await scheduler.stop()
    try {
      await app.close()
      await closePool()
    } finally {
      exit(0)
    }
  }
}

import { buildApp } from './app.js'
import { config } from './config.js'
import { closePool } from './db/pool.js'
import { createTransport } from './lib/outbox.js'
import { createShutdown } from './lib/shutdown.js'
import { startScheduler } from './lib/scheduler.js'

const app = await buildApp()

// transport پیش‌فرض فقط لاگ بدون PII است؛ ارسال واقعی به transport وصل‌شده بستگی دارد.
const outboxTransport = createTransport({ kind: config.notifications.transport, logger: app.log })

// همه کارهای دوره‌ای (نشست، outbox، انقضا، نگهداشت audit، rollup و پارتیشن‌ها)
// از جدول scheduled_jobs اجرا می‌شوند: ری‌استارت اجرای ازدست‌رفته را جبران
// می‌کند و چند نمونه API با lease دیتابیس کار تکراری نمی‌کنند.
const scheduler = config.runScheduler
  ? startScheduler({ logger: app.log, transport: outboxTransport })
  : { stop: async () => {} }

const shutdown = createShutdown({ app, scheduler, closePool, log: app.log })

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', (reason) => {
  app.log.error({ err: reason }, 'Unhandled rejection')
  shutdown('unhandledRejection')
})
process.on('uncaughtException', (error) => {
  app.log.error({ err: error }, 'Uncaught exception')
  shutdown('uncaughtException')
})

try {
  await app.listen({ port: config.port, host: config.host })
  app.log.info(`API روی http://${config.host}:${config.port}/api آماده است`)
} catch (error) {
  app.log.error({ err: error }, 'راه‌اندازی سرور شکست خورد')
  process.exit(1)
}

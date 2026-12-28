import { z } from 'zod'
import { config } from '../config.js'
import { answerChat } from '../lib/chatbot/answer.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { sanitizePlainText } from '../lib/sanitize.js'

// چت عمومی سایت. کاملاً محلی است: دانش از فایل `data/chatbot-knowledge.json`
// و آمار از همان دیتابیس سایت خوانده می‌شود؛ هیچ درخواستی به سرویس بیرونی
// نمی‌رود. متن پیام هرگز لاگ/ذخیره نمی‌شود (فقط intent/زبان/طول).

const chatSchema = z.object({
  message: z
    .string({ error: 'پیام را وارد کنید' })
    .max(4000, 'پیام طولانی‌تر از حد مجاز است')
    .transform((value) => sanitizePlainText(value).replace(/\s+/g, ' ').trim())
    .refine((value) => value.length >= 2, 'پیام باید حداقل ۲ نویسه باشد')
    .refine(
      (value) => value.length <= config.chat.maxMessageLength,
      `پیام نباید بیشتر از ${config.chat.maxMessageLength} نویسه باشد`,
    ),
})

export async function chatRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // پاسخ به ورودی کاربر وابسته است؛ کش مرورگر/پروکسی مجاز نیست.
    reply.header('Cache-Control', 'no-store')
  })

  app.post(
    '/',
    { config: { rateLimit: { ...config.chat.rateLimit, keyGenerator: ipRateLimitKey } } },
    async (request) => {
      const { message } = parseBody(chatSchema, request.body)
      const result = await answerChat(message)

      request.log.info(
        {
          intent: result.intent,
          language: result.language,
          refused: result.refused,
          chars: message.length,
        },
        'پاسخ چت',
      )

      return result
    },
  )
}

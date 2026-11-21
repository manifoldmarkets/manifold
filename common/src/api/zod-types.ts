import { z } from 'zod'
import { type JSONContent } from '@tiptap/core'

export const contentSchema: z.ZodType<JSONContent> = z.lazy(() =>
  z.intersection(
    z.record(z.any()),
    z.object({
      type: z.string().optional(),
      attrs: z.record(z.any()).optional(),
      content: z.array(contentSchema).optional(),
      marks: z
        .array(
          z.intersection(
            z.record(z.any()),
            z.object({
              type: z.string(),
              attrs: z.record(z.any()).optional(),
            })
          )
        )
        .optional(),
      text: z.string().optional(),
    })
  )
)

export const DashboardQuestionItemSchema = z
  .object({
    type: z.literal('question'),
    slug: z.string(),
  })
  .strict()

export const DashboardLinkItemSchema = z
  .object({
    type: z.literal('link'),
    url: z.string(),
  })
  .strict()

export const DashboardTextItemSchema = z
  .object({
    type: z.literal('text'),
    id: z.string(),
    content: contentSchema,
  })
  .strict()

export const DashboardItemSchema = z.union([
  DashboardQuestionItemSchema,
  DashboardLinkItemSchema,
  DashboardTextItemSchema,
])

// Zod doesn't handle z.coerce.boolean() properly for GET requests
export const coerceBoolean = z
  .union([z.boolean(), z.literal('true'), z.literal('false')])
  .transform(
    (value) => value === true || value === 'true'
  ) as z.ZodType<boolean>

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2})(?::?(\d{2}))?)$/
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

// Whether an ISO 8601 timestamp names a real date and time, e.g. not Feb 30 or
// 25:00. The format check alone accepts those, and Postgres then refuses the
// cast. Checked on the parts, not with Date, which rolls Feb 30 over to March.
export const isRealTimestamp = (value: string) => {
  const match = TIMESTAMP_PATTERN.exec(value)
  if (!match) return false
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number)
  const offsetHours = Number(match[7] ?? 0)
  const offsetMinutes = Number(match[8] ?? 0)
  if (year < 1 || month < 1 || month > 12) return false
  if (hour > 23 || minute > 59 || second > 59) return false
  if (offsetHours > 14 || offsetMinutes > 59) return false
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days = month === 2 && isLeapYear ? 29 : DAYS_IN_MONTH[month - 1]
  return day >= 1 && day <= days
}

// A timestamp used as a paging cursor. It stays a string, so the microseconds
// the database sent out come back unchanged.
export const timestampCursorSchema = z
  .string()
  .max(40)
  .refine(isRealTimestamp, 'Must be an ISO 8601 date and time')

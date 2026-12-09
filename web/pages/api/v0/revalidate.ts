import { createHash, timingSafeEqual } from 'crypto'
import type { NextApiRequest, NextApiResponse } from 'next'
import { validate } from 'web/lib/api/validator'
import { ValidationError } from 'web/lib/api/validator-types'
import { z } from 'zod'

const queryParams = z
  .object({
    // This secret is stored in both Firebase and Vercel's environment variables, as API_SECRET.
    // Callers now send it in the x-api-secret header, which stays out of
    // request logs. Remove the query form once the API, scheduler and
    // scripts (including revalidate-markets.ts) have shipped the header.
    apiSecret: z.string().optional(),
    // Path after domain: e.g. "/JamesGrugett/will-pete-buttigieg-ever-be-us-pres"
    pathToRevalidate: z.string(),
  })
  .strict()

// Sent by revalidateStaticProps in backend/shared/src/utils.ts.
const SECRET_HEADER = 'x-api-secret'

const digest = (value: string) => createHash('sha256').update(value).digest()

// Constant-time, and false when either side is missing.
const secretsMatch = (provided: string | undefined, expected?: string) =>
  !!provided &&
  !!expected &&
  timingSafeEqual(digest(provided), digest(expected))

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  let params: z.infer<typeof queryParams>
  try {
    params = validate(queryParams, req.query)
  } catch (e) {
    if (e instanceof ValidationError) {
      return res.status(400).json(e)
    }
    console.error(`Unknown error during validation: ${e}`)
    return res.status(500).json({
      error: e,
      message:
        typeof e === 'object' && e && 'message' in e
          ? e.message
          : 'Unknown error revalidating',
    })
  }

  const { pathToRevalidate } = params
  const headerSecret = req.headers[SECRET_HEADER]
  const apiSecret =
    typeof headerSecret === 'string' ? headerSecret : params.apiSecret

  if (!secretsMatch(apiSecret, process.env.API_SECRET)) {
    return res.status(401).json({ message: 'Invalid api secret' })
  }

  return await res
    .revalidate(pathToRevalidate)
    .then(() => {
      return res.json({ revalidated: true })
    })
    .catch((err) => {
      console.error('Error revalidating:', err)
      return res.status(500).json({
        error: err,
        message:
          typeof err === 'object' && err && 'message' in err
            ? err.message
            : 'Unknown error revalidating',
      })
    })
}

import {
  getConditionOptions,
  getConditionOutcomeLabel,
  getConditionStatus,
} from 'common/conditional-market'
import { onCreateMarket } from 'api/helpers/on-create-market'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from 'common/antes'
import {
  newAccountGateMessage,
  passesNewAccountGate,
} from 'shared/new-account-gate'
import {
  createBinarySchema,
  createBountySchema,
  createMultiDateSchema,
  createMultiNumericSchema,
  createMultiSchema,
  createNumberSchema,
  createNumericSchema,
  createPollSchema,
  toLiteMarket,
} from 'common/api/market-types'
import { ValidatedAPIParams } from 'common/api/schema'
import {
  Contract,
  NO_CLOSE_TIME_TYPES,
  NUMBER_CREATION_ENABLED,
  OutcomeType,
  PollType,
  PollVoterVisibility,
  add_answers_mode,
  contractUrl,
  isMultiCpmm,
  nativeContractColumnsArray,
} from 'common/contract'
import { FREE_MARKET_USER_ID, getAnte } from 'common/economy'
import { MAX_GROUPS_PER_MARKET } from 'common/group'
import { getAnswerProbsError, getNewContract } from 'common/new-contract'
import { getMultiNumericAnswerBucketRangeNames } from 'common/number'
import { getPseudoProbability } from 'common/pseudo-numeric'
import { STONK_INITIAL_PROB } from 'common/stonk'
import { convertAnswer } from 'common/supabase/contracts'
import { convertUser } from 'common/supabase/users'
import { Row } from 'common/supabase/utils'
import { removeUndefinedProps } from 'common/util/object'
import { randomString } from 'common/util/random'
import { slugify } from 'common/util/slugify'
import { camelCase, first } from 'lodash'
import {
  canInheritLinkedCloseTime,
  getLinkChildError,
  getLinkParentError,
} from 'common/market-links'
import { generateAntes } from 'shared/create-contract-helpers'
import { getCloseDate } from 'shared/helpers/ai-close-date'
import { betsQueue } from 'shared/helpers/fn-queue'
import { answerToRow } from 'shared/supabase/answers'
import {
  generateContractEmbeddings,
  getContractsDirect,
} from 'shared/supabase/contracts'
import {
  SupabaseDirectClient,
  createSupabaseDirectClient,
  pgp,
} from 'shared/supabase/init'
import {
  getLinkParentCandidate,
  lockMarketLinkContracts,
  lockMarketLinkFundingUser,
  upsertMarketLink,
} from 'shared/supabase/market-links'
import { bulkInsertQuery } from 'shared/supabase/utils'
import { anythingToRichText } from 'shared/tiptap'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import {
  addGroupToContract,
  canUserAddGroupToMarket,
} from 'shared/update-group-contracts-internal'
import {
  AUTO_TAG_API_MARKET_CREATIONS,
  autoTagUntaggedContract,
} from 'shared/helpers/topic-matching'
import { getContract, htmlToRichText, isProd, log } from 'shared/utils'
import {
  broadcastNewAnswer,
  broadcastNewContract,
} from 'shared/websockets/helpers'
import { z } from 'zod'
import { APIError, AuthedUser, type APIHandler } from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'
type Body = ValidatedAPIParams<'market'>

class LinkedCreationFundingBusy extends Error {}

const LINKED_CREATION_MAX_ATTEMPTS = 5

async function retryLinkedCreation<T>(run: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      // Only the deliberate NOWAIT preflight is retryable here. Never rerun
      // a creation that has reached ante movement or other side effects.
      if (!(error instanceof LinkedCreationFundingBusy)) throw error
      if (attempt + 1 === LINKED_CREATION_MAX_ATTEMPTS)
        throw new APIError(
          503,
          'The funding account is busy. Please try again.'
        )
      // The failed transaction and local queue slot have both been released.
      // Give normal payouts time to finish, with jitter to avoid replicas
      // retrying together. Four waits total 1.5–3 seconds; no writes retry.
      const delayMs = 100 * 2 ** attempt * (1 + Math.random())
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

export const createMarket: APIHandler<'market'> = onlyUsersWhoCanPerformAction(
  'createMarket',
  async (body, auth) => {
    const pg = createSupabaseDirectClient()
    const { groupIds } = body
    const groups = groupIds
      ? await Promise.all(
          groupIds.map(async (gId) =>
            getGroupCheckPermissions(pg, gId, auth.uid)
          )
        )
      : null

    const { contract: market, user } = await createMarketHelper(body, auth)
    // TODO upload answer images to GCP if provided
    if (groups) {
      await Promise.allSettled(
        groups.map(async (g) => {
          await addGroupToContract(pg, market, g)
        })
      )
    }
    // Should have the embedding ready for the related contracts cache
    return {
      result: toLiteMarket(market),
      continue: async () => {
        const embedding = await generateContractEmbeddings(market, pg).catch(
          (e) =>
            log.error(
              `Failed to generate embeddings, returning ${market.id} `,
              e
            )
        )
        broadcastNewContract(market, user)
        if ('answers' in market) {
          market.answers.forEach(broadcastNewAnswer)
        }
        await onCreateMarket(market, embedding)
        await maybeAutoTagApiMarket(pg, market, groupIds)
      },
    }
  }
)

// API counterpart to the web UI's getSimilarGroupsToContract suggester,
// for markets created without groupIds. On; AUTO_TAG_API_MARKET_CREATIONS is
// the kill switch.
async function maybeAutoTagApiMarket(
  pg: SupabaseDirectClient,
  market: Contract,
  groupIdsProvided: string[] | null | undefined
) {
  if (!AUTO_TAG_API_MARKET_CREATIONS) return
  if (groupIdsProvided && groupIdsProvided.length > 0) return
  if (market.visibility !== 'public') return
  if (market.outcomeType === 'STONK' || market.outcomeType === 'POLL') return

  try {
    const matches = await autoTagUntaggedContract(pg, market)
    if (matches.length > 0) {
      log(
        `Auto-tagged API market ${market.id} with: ${matches
          .map((m) => m.slug)
          .join(', ')}`
      )
    }
  } catch (err) {
    log.error('Auto-tag failed for market ' + market.id, { err })
  }
}

export async function createMarketHelper(body: Body, auth: AuthedUser) {
  const {
    question,
    description,
    descriptionHtml,
    descriptionMarkdown,
    descriptionJson,
    closeTime: closeTimeRaw,
    outcomeType,
    extraLiquidity,
    isTwitchContract,
    utcOffset,
    min,
    max,
    initialProb,
    isLogScale,
    answers,
    addAnswersMode,
    shouldAnswersSumToOne,
    totalBounty,
    isAutoBounty,
    visibility,
    idempotencyKey,
    sportsStartTimestamp,
    sportsEventId,
    sportsLeague,
    answerShortTexts,
    answerImageUrls,
    answerProbs,
    takerAPIOrdersDisabled,
    liquidityTier,
    unit,
    midpoints,
    timezone,
    voterVisibility,
    pollType,
    maxSelections,
  } = validateMarketBody(body)
  const { linkedToContractId, linkRelation, neverCloses, condition } = body
  if (
    condition &&
    outcomeType !== 'BINARY' &&
    !(outcomeType === 'MULTIPLE_CHOICE' && shouldAnswersSumToOne)
  )
    throw new APIError(
      400,
      'Conditional markets must be binary or single-winner multiple choice.'
    )

  const userId = auth.uid

  const pg = createSupabaseDirectClient()

  // A retry must identify the already-created market even if its parent has
  // since closed, resolved, or become ineligible. Do this before defaults too.
  const duplicateSubmissionUrl = await getDuplicateSubmissionUrl(
    idempotencyKey,
    pg
  )
  if (duplicateSubmissionUrl) {
    throw new APIError(
      400,
      'Contract has already been created at ' + duplicateSubmissionUrl
    )
  }

  // The market this one is about. Checked before any mana moves; the link is
  // written in the same transaction as the market.
  let linkParentCloseTime: number | undefined
  if (linkedToContractId) {
    if (visibility !== 'public')
      throw new APIError(
        400,
        'Only public markets can be linked to another market.'
      )
    const parent = await getLinkParentCandidate(pg, linkedToContractId)
    const linkError = getLinkParentError(parent)
    if (linkError) throw new APIError(400, linkError)
    linkParentCloseTime = parent?.closeTime ?? undefined
  }

  const hasOtherAnswer = addAnswersMode !== 'DISABLED' && shouldAnswersSumToOne
  const numAnswers = (answers?.length ?? 0) + (hasOtherAnswer ? 1 : 0)

  // Bountied questions use the totalBounty as their ante (the bounty pool
  // IS the seed liquidity). The cast is needed because prize-drawing's
  // schema changes narrowed BOUNTIED_QUESTION out of the runtime type
  // here, but the value can still arrive via createBountySchema in the
  // request body.
  const ante =
    (outcomeType as string) === 'BOUNTIED_QUESTION' && totalBounty
      ? totalBounty
      : getAnte(outcomeType, numAnswers, liquidityTier)
  const totalMarketCost = ante + (extraLiquidity ?? 0)
  if (ante < 1) throw new APIError(400, 'Ante must be at least 1')

  // Copy the parent's deadline once unless explicitly overridden. STONKs and
  // bounties keep their native no-close default; polls can inherit or opt out.
  const shouldInheritCloseTime =
    closeTimeRaw === undefined &&
    !neverCloses &&
    canInheritLinkedCloseTime(outcomeType)
  const defaultCloseTime = neverCloses
    ? undefined
    : await getCloseTimestamp(
        shouldInheritCloseTime ? linkParentCloseTime : closeTimeRaw,
        question,
        outcomeType,
        utcOffset
      )

  if (
    defaultCloseTime !== undefined &&
    (!Number.isFinite(defaultCloseTime) || defaultCloseTime <= Date.now())
  )
    throw new APIError(400, 'Question must close in the future')

  const isFree = userId === FREE_MARKET_USER_ID && totalMarketCost <= 100
  const house = isProd()
    ? HOUSE_LIQUIDITY_PROVIDER_ID
    : DEV_HOUSE_LIQUIDITY_PROVIDER_ID
  const providerId = isFree ? house : userId
  // Resolution pays users before updating the parent. Share its queue key
  // locally; the NOWAIT payer preflight prevents the inverse lock order
  // from deadlocking across replicas.
  const queueDependencies = Array.from(
    new Set([
      userId,
      ...[linkedToContractId, condition?.contractId].filter(
        (id): id is string => !!id
      ),
    ])
  )

  const enqueueCreation = <T>(run: () => Promise<T>) => {
    const attempt = () => betsQueue.enqueueFn(run, queueDependencies)
    return linkedToContractId || condition
      ? retryLinkedCreation(attempt)
      : attempt()
  }
  return await enqueueCreation(async () => {
    return pg.tx(async (tx) => {
      let closeTime = defaultCloseTime
      let storedCondition: Contract['condition']
      const sourceIds = [condition?.contractId, linkedToContractId].filter(
        (id): id is string => !!id
      )
      if (sourceIds.length) await lockMarketLinkContracts(tx, sourceIds)
      if (condition) {
        const source = await getContract(tx, condition.contractId)
        if (
          !source ||
          source.visibility !== 'public' ||
          source.deleted ||
          source.token !== 'MANA' ||
          !getConditionOptions(source).some(
            (option) =>
              option.outcome === condition.outcome &&
              option.answerId === condition.answerId
          ) ||
          getConditionStatus(source, condition) !== 'pending'
        )
          throw new APIError(
            400,
            'Select a public mana market with an unresolved outcome.'
          )
        storedCondition = {
          ...condition,
          source: {
            question: source.question,
            creatorUsername: source.creatorUsername,
            slug: source.slug,
            outcomeLabel: getConditionOutcomeLabel(source, condition),
          },
        }
        // Write the source row so a concurrent serializable resolution sees the
        // new child or must retry, even if its snapshot predates this insert.
        await tx.none('update contracts set data = data where id = $1', [
          source.id,
        ])
      }
      if (linkedToContractId) {
        // The child does not exist yet. Lock the existing parent before any
        // inserts or funds move, then reread using a fresh statement snapshot.
        const parent = await getLinkParentCandidate(tx, linkedToContractId)
        const linkError = getLinkParentError(parent)
        if (linkError) throw new APIError(400, linkError)
        if (shouldInheritCloseTime)
          closeTime =
            parent?.closeTime ??
            (NO_CLOSE_TIME_TYPES.includes(outcomeType)
              ? undefined
              : defaultCloseTime)
      }
      if (
        closeTime !== undefined &&
        (!Number.isFinite(closeTime) || closeTime <= Date.now())
      )
        throw new APIError(400, 'Question must close in the future')

      if (linkedToContractId || condition) {
        try {
          await lockMarketLinkFundingUser(tx, providerId)
        } catch (error: unknown) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === '55P03'
          )
            throw new LinkedCreationFundingBusy()
          throw error
        }
      }

      const proposedSlug = slugify(question)

      const userAndSlugResult = await tx.multi(
        `select * from users where id = $1 limit 1;
        select 1 from contracts where slug = $2 limit 1;`,
        [userId, proposedSlug]
      )
      const user = first(userAndSlugResult[0].map(convertUser))
      if (!user) throw new APIError(401, 'Your account was not found')

      // Creating unlisted markets is a new-account anti-spam gate, not a
      // bonus gate.
      if (
        visibility === 'unlisted' &&
        !(await passesNewAccountGate(tx, user))
      ) {
        throw new APIError(
          403,
          newAccountGateMessage('Creating unlisted markets')
        )
      }

      if (!isFree && totalMarketCost > user.balance)
        throw new APIError(403, `Balance must be at least ${totalMarketCost}.`)
      if (isFree) {
        const contractsToday = await tx.oneOrNone(
          `select count(*) from contracts where creator_id = $1 and created_time > now() - interval '1 day'`,
          [userId]
        )
        if (contractsToday && contractsToday.count >= 5)
          throw new APIError(
            403,
            'Tumblingnomics has reached its breaking point. No more free markets today.'
          )
      }
      const isCursedUser = user.name === 'Rima Akter'

      const slug = getSlug(!!first(userAndSlugResult[1]), proposedSlug)

      const contract = getNewContract(
        removeUndefinedProps({
          id: idempotencyKey ?? randomString(),
          slug,
          creator: user,
          question,
          outcomeType,
          description:
            typeof description !== 'string' && description
              ? description
              : anythingToRichText({
                  raw: description,
                  html: descriptionHtml,
                  markdown: descriptionMarkdown,
                  jsonString: descriptionJson,
                  // default: use a single empty space as the description
                }) ?? htmlToRichText(`<p> </p>`),
          initialProb: initialProb ?? 50,
          ante,
          closeTime,
          visibility: isCursedUser ? 'unlisted' : visibility,
          isTwitchContract,
          min: min ?? 0,
          max: max ?? 0,
          isLogScale: isLogScale ?? false,
          answers: answers ?? [],
          answerShortTexts,
          answerImageUrls,
          answerProbs,
          addAnswersMode,
          shouldAnswersSumToOne,
          isAutoBounty,
          token: 'MANA',
          sportsStartTimestamp,
          sportsEventId,
          sportsLeague,
          takerAPIOrdersDisabled,
          unit: unit ?? '',
          midpoints: midpoints,
          timezone: timezone,
          voterVisibility: voterVisibility as PollVoterVisibility | undefined,
          pollType: pollType as PollType | undefined,
          maxSelections: maxSelections,
        })
      )
      // Moderation can override the requested visibility. Check the actual
      // child before inserting it or moving any mana.
      if (linkedToContractId) {
        const childError = getLinkChildError({
          visibility: contract.visibility,
          deleted: !!contract.deleted,
          childCount: 0,
        })
        if (childError) throw new APIError(400, childError)
      }
      if (storedCondition) contract.condition = storedCondition
      const nativeColumns = nativeContractColumnsArray.filter(
        (column) => column !== 'data'
      )
      const nativeValues = nativeColumns.map((column) => {
        const camelKey = camelCase(column) as keyof Contract
        return camelKey in contract ? contract[camelKey] : null
      })
      const nativeKeys = nativeColumns.map(camelCase)

      const contractDataToInsert = Object.fromEntries(
        Object.entries(contract).filter(([key]) => !nativeKeys.includes(key))
      )
      const insertAnswersQuery = isMultiCpmm(contract)
        ? bulkInsertQuery('answers', contract.answers.map(answerToRow), true)
        : 'select 1 where false'
      const contractQuery = pgp.as.format(
        `insert into contracts
        (id, data, ${nativeColumns.join(',')})
         values ($1, $2, ${nativeValues.map((_, i) => `$${i + 3}`)});`,
        [contract.id, JSON.stringify(contractDataToInsert), ...nativeValues]
      )
      const result = await tx.multi(
        `${contractQuery};
       ${insertAnswersQuery};`
      )

      if (result[1].length > 0 && isMultiCpmm(contract)) {
        contract.answers = result[1].map(convertAnswer)
      }
      await runTxnOutsideBetQueue(tx, {
        fromId: providerId,
        fromType: 'USER',
        toId: contract.id,
        toType: 'CONTRACT',
        amount: ante,
        token: 'M$',
        category: 'CREATE_CONTRACT_ANTE',
      })

      log('created contract ', {
        userUserName: user.username,
        userId: user.id,
        question,
        ante: ante || 0,
      })

      await generateAntes(tx, providerId, contract, ante, totalMarketCost)

      if (linkedToContractId) {
        await upsertMarketLink(tx, {
          childId: contract.id,
          parentId: linkedToContractId,
          relation: linkRelation ?? 'related',
          createdBy: userId,
        })
      }

      return { contract, user }
    })
  })
}

async function getDuplicateSubmissionUrl(
  idempotencyKey: string | undefined,
  pg: SupabaseDirectClient
): Promise<string | undefined> {
  if (!idempotencyKey) return undefined
  const contracts = await getContractsDirect([idempotencyKey], pg)
  if (contracts.length > 0) {
    return contractUrl(contracts[0])
  }
  return undefined
}

async function getCloseTimestamp(
  closeTime: number | Date | undefined,
  question: string,
  outcomeType: OutcomeType,
  utcOffset?: number
): Promise<number | undefined> {
  if (closeTime) {
    return typeof closeTime === 'number' ? closeTime : closeTime.getTime()
  }
  if (NO_CLOSE_TIME_TYPES.includes(outcomeType)) {
    return closeTime
  }
  const aiResult = await getCloseDate(question, utcOffset)
  return aiResult?.closeTime ?? Date.now() + 7 * 24 * 60 * 60 * 1000
}

const getSlug = (preexistingContract: boolean, proposedSlug: string) => {
  return preexistingContract
    ? proposedSlug + '-' + randomString()
    : proposedSlug
}

function validateMarketBody(body: Body) {
  const {
    question,
    description,
    descriptionHtml,
    descriptionMarkdown,
    descriptionJson,
    closeTime,
    outcomeType,
    groupIds,
    visibility = 'public',
    isTwitchContract,
    utcOffset,
    extraLiquidity,
    liquidityTier,
    idempotencyKey,
    sportsStartTimestamp,
    sportsEventId,
    sportsLeague,
    takerAPIOrdersDisabled,
  } = body

  if (body.neverCloses && (outcomeType !== 'POLL' || closeTime !== undefined))
    throw new APIError(400, 'Only polls without a close time can never close.')

  if (groupIds && groupIds.length > MAX_GROUPS_PER_MARKET)
    throw new APIError(
      400,
      `You may only tag up to ${MAX_GROUPS_PER_MARKET} topics on a question`
    )

  let min: number | undefined,
    max: number | undefined,
    initialProb: number | undefined,
    isLogScale: boolean | undefined,
    answers: string[] | undefined,
    answerShortTexts: string[] | undefined,
    answerImageUrls: string[] | undefined,
    answerProbs: number[] | undefined,
    addAnswersMode: add_answers_mode | undefined,
    shouldAnswersSumToOne: boolean | undefined,
    totalBounty: number | undefined,
    isAutoBounty: boolean | undefined,
    unit: string | undefined,
    midpoints: number[] | undefined,
    timezone: string | undefined,
    voterVisibility: PollVoterVisibility | undefined,
    pollType: PollType | undefined,
    maxSelections: number | undefined

  if (outcomeType === 'PSEUDO_NUMERIC') {
    const parsed = validateMarketType(outcomeType, createNumericSchema, body)

    ;({ min, max, isLogScale } = parsed)
    const { initialValue } = parsed

    if (max - min <= 0.01)
      throw new APIError(400, 'Max must be greater than min by more than 0.01')
    if (initialValue <= min || initialValue >= max)
      throw new APIError(400, 'Invalid range.')

    initialProb = getPseudoProbability(initialValue, min, max, isLogScale) * 100

    if (initialProb < 1 || initialProb > 99)
      if (outcomeType === 'PSEUDO_NUMERIC')
        throw new APIError(
          400,
          `Initial value is too ${initialProb < 1 ? 'low' : 'high'}`
        )
      else throw new APIError(400, 'Invalid initial probability.')
  }
  if (outcomeType === 'STONK') {
    initialProb = STONK_INITIAL_PROB
  }

  if (outcomeType === 'BINARY') {
    const parsed = validateMarketType(outcomeType, createBinarySchema, body)

    ;({ initialProb } = parsed)
  }
  if (outcomeType === 'NUMBER') {
    if (!NUMBER_CREATION_ENABLED)
      throw new APIError(
        400,
        'Creating numeric markets is not currently enabled.'
      )
    ;({ min, max } = validateMarketType(outcomeType, createNumberSchema, body))
    if (min >= max)
      throw new APIError(400, 'Numeric markets must have min < max.')
    const { precision } = validateMarketType(
      outcomeType,
      createNumberSchema,
      body
    )
    answers = getMultiNumericAnswerBucketRangeNames(min, max, precision)
    if (answers.length < 2)
      throw new APIError(
        400,
        'Numeric markets must have at least 2 answer buckets.'
      )
  }
  if (outcomeType === 'MULTI_NUMERIC') {
    ;({ answers, midpoints, unit, shouldAnswersSumToOne } = validateMarketType(
      outcomeType,
      createMultiNumericSchema,
      body
    ))
    if (answers.length < 2)
      throw new APIError(
        400,
        'Numeric markets must have at least 2 answer buckets.'
      )
    if (answers.length !== midpoints.length)
      throw new APIError(
        400,
        'Number of answers must match number of midpoints.'
      )
  }
  if (outcomeType === 'DATE') {
    ;({ answers, midpoints, shouldAnswersSumToOne, timezone } =
      validateMarketType(outcomeType, createMultiDateSchema, body))
    if (answers.length < 2)
      throw new APIError(
        400,
        'Numeric markets must have at least 2 answer buckets.'
      )
    if (answers.length !== midpoints.length)
      throw new APIError(
        400,
        'Number of answers must match number of midpoints.'
      )
  }

  if (outcomeType === 'MULTIPLE_CHOICE') {
    ;({
      answers,
      answerShortTexts,
      answerImageUrls,
      answerProbs,
      addAnswersMode,
      shouldAnswersSumToOne,
    } = validateMarketType(outcomeType, createMultiSchema, body))
    // Answers sum to one unless the creator says otherwise (getNewContract
    // applies the same default), and that decides whether an "Other" answer
    // gets created, so resolve it here before anything counts the answers.
    shouldAnswersSumToOne = shouldAnswersSumToOne ?? true
    const hasOtherAnswer =
      addAnswersMode !== 'DISABLED' && shouldAnswersSumToOne
    const numAnswers = answers.length + (hasOtherAnswer ? 1 : 0)
    if (answerProbs) {
      const error = getAnswerProbsError({
        answerProbs,
        numAnswers: answers.length,
        shouldAnswersSumToOne,
        hasOtherAnswer,
      })
      if (error) throw new APIError(400, error)
    }
    // Unfortunately this is a requirement because if we don't add an answer,
    // then the market creation cost will just be lost. If we just set totalLiquidity to 0,
    // then the answer costs will be calculated based on 0, which is not what we want.
    if (numAnswers < 1)
      throw new APIError(
        400,
        'Multiple choice markets must have at least 1 answer.'
      )
    if (answers.length < 2 && addAnswersMode === 'DISABLED')
      throw new APIError(
        400,
        'Multiple choice markets must have at least 2 answers if adding answers is disabled.'
      )
  }

  if (outcomeType === 'BOUNTIED_QUESTION') {
    ;({ totalBounty, isAutoBounty } = validateMarketType(
      outcomeType,
      createBountySchema,
      body
    ))
  }

  if (outcomeType === 'POLL') {
    ;({ answers, voterVisibility, pollType, maxSelections } =
      validateMarketType(outcomeType, createPollSchema, body))
    // Validate maxSelections
    if (
      maxSelections !== undefined &&
      answers &&
      maxSelections > answers.length
    ) {
      throw new APIError(
        400,
        'maxSelections cannot be greater than the number of options'
      )
    }
  }

  return {
    question,
    description,
    descriptionHtml,
    descriptionMarkdown,
    descriptionJson,
    closeTime,
    outcomeType,
    groupIds,
    visibility,
    extraLiquidity,
    isTwitchContract,
    utcOffset,
    min,
    max,
    initialProb,
    isLogScale,
    answers,
    addAnswersMode,
    shouldAnswersSumToOne,
    totalBounty,
    isAutoBounty,
    liquidityTier,
    idempotencyKey,
    sportsStartTimestamp,
    sportsEventId,
    sportsLeague,
    answerShortTexts,
    answerImageUrls,
    answerProbs,
    takerAPIOrdersDisabled,
    unit,
    midpoints,
    timezone,
    voterVisibility,
    pollType,
    maxSelections,
  }
}

function validateMarketType<T extends z.ZodType>(
  outcome: string,
  schema: T,
  val: unknown
) {
  const result = schema.safeParse(val)
  if (result.success) return result.data as z.infer<T>
  throw new APIError(
    400,
    `Wrong props for ${outcome} question.`,
    result.error.message
  )
}

async function getGroupCheckPermissions(
  pg: SupabaseDirectClient,
  groupId: string,
  userId: string
) {
  const result = await pg.oneOrNone<
    Row<'groups'> & { member_role: string | null }
  >(
    `
    select g.*, gm.role as member_role
    from groups g
    left join group_members gm on g.id = gm.group_id and gm.member_id = $2
    where g.id = $1
  `,
    [groupId, userId]
  )

  if (!result) {
    throw new APIError(404, 'No group exists with the given group ID.')
  }

  const { member_role, ...group } = result
  const membership = member_role
    ? {
        role: member_role,
        group_id: group.id,
        member_id: userId,
        created_time: null,
      }
    : undefined

  if (
    !canUserAddGroupToMarket({
      userId,
      group,
      membership,
    })
  ) {
    throw new APIError(
      403,
      `User does not have permission to add this market to group "${group.name}".`
    )
  }

  return group
}

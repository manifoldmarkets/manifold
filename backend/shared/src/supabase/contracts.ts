import { APIError } from 'common/api/utils'
import {
  Contract,
  CPMMMultiContract,
  isMultiCpmm,
  nativeContractColumnsArray,
} from 'common/contract'
import { isAdminId } from 'common/envs/constants'
import { convertAnswer, convertContract } from 'common/supabase/contracts'
import { Tables } from 'common/supabase/utils'
import { camelCase, groupBy, sortBy, uniq } from 'lodash'
import { generateEmbeddings } from 'shared/helpers/openai-utils'
import { aiModels, promptAI } from 'shared/helpers/prompt-ai'
import { pgp, SupabaseDirectClient } from 'shared/supabase/init'
import { contractColumnsToSelect, log } from 'shared/utils'
import { broadcastUpdatedContract } from 'shared/websockets/helpers'
import { DataUpdate, update, updateData } from './utils'
// used for API to allow slug as param
export const getContractIdFromSlug = async (
  pg: SupabaseDirectClient,
  slug?: string
) => {
  if (!slug) return undefined
  const id = await pg.oneOrNone(
    `select id from contracts where slug = $1`,
    [slug],
    (r) => r?.id as string
  )
  if (!id) throw new APIError(400, 'No contract found with that slug')
  return id
}

export const getUniqueBettorIds = async (
  contractId: string,
  pg: SupabaseDirectClient
) => {
  const res = await pg.manyOrNone(
    `
      select distinct user_id
      from contract_bets
      where contract_id = $1

      union

      select user_id
      from contract_perp_events
      where contract_id = $1
        and user_id is not null
        and event_type in ('open', 'add', 'close')`,
    [contractId]
  )
  return res.map((r) => r.user_id as string)
}

export const getUniqueVoterIds = async (
  contractId: string,
  pg: SupabaseDirectClient
) => {
  return await pg.map(
    `select distinct user_id
       from votes cb
        where contract_id = $1
       `,
    [contractId],
    (r) => r.user_id
  )
}

export const getContractsDirect = async (
  contractIds: string[],
  pg: SupabaseDirectClient
) => {
  const ids = uniq(contractIds)
  if (ids.length === 0) return [] as Contract[]

  const results = await pg.multi(
    `select ${contractColumnsToSelect} from contracts
            where id in ($1:list);
            select * from answers where contract_id in ($1:list);
            `,
    [ids]
  )
  const contracts = results[0].map(convertContract)
  // Group the answers in one pass. Filtering every answer once per contract
  // is O(contracts x answers), which froze an API worker for 12 minutes on
  // 2026-11-21 when a request passed it a whole account's markets.
  const answersByContract = groupBy(
    results[1].map(convertAnswer),
    (a) => a.contractId
  )
  for (const contract of contracts) {
    if (!isMultiCpmm(contract)) continue
    const multiContract = contract as CPMMMultiContract
    multiContract.answers = sortBy(
      answersByContract[contract.id] ?? [],
      (a) => a.index
    )
  }
  return contracts
}

export const getUniqueBettorIdsForAnswer = async (
  contractId: string,
  answerId: string,
  pg: SupabaseDirectClient
) => {
  const res = await pg.manyOrNone(
    `select distinct user_id
      from contract_bets
      where contract_id = $1
      and answer_id = $2
      and is_redemption = false`,
    [contractId, answerId]
  )
  return res.map((r) => r.user_id as string)
}

export const getContractFollowerIds = async (
  contractId: string,
  pg: SupabaseDirectClient
) => {
  const followerIds = await pg.manyOrNone<{ follow_id: string }>(
    `select follow_id from contract_follows where contract_id = $1`,
    [contractId]
  )
  return followerIds.map((f) => f.follow_id)
}

export const getContractLikerIds = async (
  contractId: string,
  pg: SupabaseDirectClient
) => {
  const likedUserIds = await pg.manyOrNone<{ user_id: string }>(
    `select user_id from user_reactions
               where content_id = $1
               and content_type = 'contract'`,
    [contractId]
  )
  return likedUserIds.map((r) => r.user_id)
}

export const getContractGroupMemberIds = async (
  contractId: string,
  pg: SupabaseDirectClient
) => {
  const contractGroups = await pg.manyOrNone(
    `select distinct group_id  from group_contracts
                where contract_id = $1`,
    [contractId]
  )
  const groupIds = contractGroups.map((cg) => cg.group_id)

  if (groupIds.length === 0) return []
  const contractGroupMemberIds = await pg.manyOrNone<{ member_id: string }>(
    `select distinct member_id from group_members
                where group_id = any($1)`,
    [groupIds]
  )
  return contractGroupMemberIds.map((r) => r.member_id)
}

export const isContractNonPredictive = async (contract: Contract) => {
  const isStonk = contract.outcomeType === 'STONK'
  if (isStonk) return true

  const questionIncludesDailyCoinflip =
    (contract.question.trim().toLowerCase().includes('coin') &&
      contract.question.trim().toLowerCase().includes('flip')) ||
    contract.question.trim().toLowerCase().includes('Daily 4 sided dice roll')
  if (questionIncludesDailyCoinflip) return true

  if (contract.creatorUsername === 'ManifoldLove') return true

  // Check for self-referential markets using Gemini
  const systemPrompt = `You are a market analysis assistant. Your task is to determine if a market question is self-referential - meaning it refers to itself, its own traders, or its own resolution in a way that makes it non-predictive. Non-sensical markets are not predictive, either.

Examples of self-referential markets:
${unrankedMarketExamples}

Examples of non-self-referential markets:
- "Will the S&P 500 be above 5000 by the end of 2024?"
- "Will Biden win the 2024 election?"
- "Will SpaceX launch Starship in 2024?"

Respond with a JSON object containing:
{
  "isSelfReferential": boolean,
}`

  try {
    const result = await promptAI<{ isSelfReferential?: boolean }>(
      contract.question,
      {
        model: aiModels.haiku,
        system: systemPrompt,
        parseAsJson: true,
      }
    )
    log('isContractNonPredictive AI result:', result)
    return !!result.isSelfReferential
  } catch (error) {
    log.error('Error checking for self-referential market:', {
      error: error instanceof Error ? error.message : String(error),
    })
    return false // Default to false if we can't determine
  }
}

const unrankedMarketExamples = `
Will all individual "YES" traders in this market a unique MAX PAYOUT when this market closes?

One year from now, will the percentage that this question resolves YES (as shown by Manifold) be above 50%?

Daily coinflip

Will my net worth be above Ṁ20,000 in a week?

Will the standard deviation of the bets on this question exceed 80?

Will this question get X traders before April 1 first 2025

Will this question get over 999.5 traders by 2030

Will this market get at least 77 traders by the end of 2025?

If this market stays ≥97% for 24 hours straight, it resolves YES. If it stays ≤3% for 24 hours straight, it resolves NO.
Will 'Will the majority of traders hold "no" when this market closes?' close with a trader holding >=500 shares?

Will this market have less than 25 participants on close (in one day)?

Will this market resolve between 30.01% and 69.99%?

This market resolves YES if chance >=50% at time of closing January 9th. Otherwise NO.
`

export const getContractPrivacyWhereSQLFilter = (
  uid: string | undefined,
  contractIdString: string,
  creatorId?: string,
  staffPowers = true
) => {
  // contractIdString is a column reference supplied by the caller's code.
  const otherVisibilitySQL = pgp.as.format(
    `
  OR (visibility = 'unlisted'
    AND (
     creator_id=$1
     OR $2
     OR exists(
         select 1 from contract_bets where contract_id = $3:raw and user_id = $1)
     OR exists(
         select 1 from contract_perp_events where contract_id = $3:raw and user_id = $1
           and event_type in ('open', 'add', 'close'))
     ))`,
    [uid, staffPowers && isAdminId(uid ?? '_'), contractIdString]
  )
  return !!creatorId && !!uid && creatorId === uid
    ? ''
    : `(visibility = 'public' ${uid ? otherVisibilitySQL : ''})`
}

export const getUsersWithAccessToContract = async (
  contract: Contract,
  pg: SupabaseDirectClient
): Promise<string[]> => {
  return await pg.map(
    `
    select member_id FROM group_members
    JOIN group_contracts ON group_members.group_id = group_contracts.group_id
    WHERE group_contracts.contract_id = $1
    `,
    [contract.id],
    (row: { member_id: string }) => row.member_id
  )
}

export const generateContractEmbeddings = async (
  contract: Contract,
  pg: SupabaseDirectClient
) => {
  const embedding = await generateEmbeddings(contract.question)
  if (!embedding) return

  return await pg.one(
    `insert into contract_embeddings (contract_id, embedding)
            values ($1, $2)
            on conflict (contract_id) do nothing
            returning embedding
          `,
    [contract.id, embedding]
  )
}

export const updateContract = async (
  pg: SupabaseDirectClient,
  contractId: string,
  // TODO: can't figure out how to exclude native columns from DataUpdate
  update: DataUpdate<'contracts'>,
  options?: {
    // Pass false inside a transaction that may be retried, and broadcast the
    // updated fields of the returned contract once it has committed (see
    // AnswerWriteOptions in ./answers.ts).
    broadcast?: boolean
  }
) => {
  if (Object.keys(update).some((k) => nativeContractColumnsArray.includes(k))) {
    throw new APIError(500, 'Cannot update native columns via data update')
  }
  const fullUpdate = { ...update, id: contractId }
  const newContract = convertContract(
    await updateData(pg, 'contracts', 'id', fullUpdate)
  )
  log('updated contract', update)
  if (options?.broadcast !== false) broadcastContractUpdate(newContract, update)
  return newContract
}

// What updateContract broadcasts: the written fields as stored. After a write
// made with broadcast: false, call it once the transaction has committed.
export const broadcastContractUpdate = (
  contract: Contract,
  update: DataUpdate<'contracts'>
) => {
  const updatedValues = Object.fromEntries(
    Object.keys({ ...update, id: contract.id }).map((k) => [
      k,
      contract[k as keyof Contract] ?? null,
    ])
  ) as Partial<Contract> & { id: string }
  broadcastUpdatedContract(contract.visibility, updatedValues)
}

export const updateContractNativeColumns = async (
  pg: SupabaseDirectClient,
  contractId: string,
  updated: Tables['contracts']['Update']
) => {
  const fullUpdate = { ...updated, id: contractId }
  const newContract = convertContract(
    await update(pg, 'contracts', 'id', fullUpdate)
  )
  log('updated contract native columns', updated)
  const updatedValues = Object.fromEntries(
    Object.keys(fullUpdate).map((k) => {
      const camelKey = camelCase(k)
      return [camelKey, newContract[camelKey as keyof Contract] ?? null]
    })
  ) as Partial<Contract> & { id: string }
  broadcastUpdatedContract(newContract.visibility, updatedValues)
  return newContract
}

export const boostContractImmediately = async (
  pg: SupabaseDirectClient,
  contract: Contract
) => {
  await updateContractNativeColumns(pg, contract.id, {
    boosted: true,
    importance_score: Math.min(
      Math.max(contract.importanceScore + 0.5, 0.9),
      1
    ),
  })
}

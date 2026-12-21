-- The markets wave 3 of the cpmm-multi-2 conversion can take (the script run
-- with --independent): open cpmm-multi-1 multiple choice mana markets whose
-- answers don't sum to one (shouldAnswersSumToOne false, null or unset: any
-- other value than a JSON boolean is refused), with at least 2 answers and
-- at least one of them open, every answer's resolution and resolution time
-- both set or both unset and no resolution the empty string, no Other answer,
-- no special liquidity per answer, p 0.5 as a double on every answer, every
-- answer's pool at least 1e-300 on both sides (CONVERSION_MIN_POOL_SIDE), an
-- open answer's no deeper than 1e7 a side and a resolved one's than 1e9, no
-- sweepstakes twin, a subsidyPool on record between 0 and 1e7, no answer's
-- pending liquidity negative and no open answer's above 1e7, every open
-- answer's stored probability its pool's, a cached answers array of string
-- ids naming only live answers, and no null answer balances. See
-- dev-docs/cpmm-multi-2-conversion.md.
--
-- Unlike wave 1 and 2 it lists markets with resolved answers, answers' own
-- pending liquidity, resting limit orders, no liquidity provisions on record,
-- and answers at any price: on an independent market at p = 0.5 those trade,
-- fill and pay out the same on both mechanisms. The columns say how many of
-- each a market has.
--
-- Read-only. It lists candidates for an allowlist; it decides nothing. The
-- script (backend/scripts/convert-mc-to-cpmm-multi-2.ts --independent) checks
-- every market again, on its own, in a dry run and under a lock before it
-- converts, and makes checks this query doesn't: that the providers' shares
-- of the pools are sound, that every payout is a finite number, and that
-- adding liquidity the cpmm-multi-2 way, to the whole market and to each
-- answer, holds every price and loses nothing. Its bounds are a little wider
-- than the script's (by 1e-12), as it works in exact decimals and the script
-- in doubles: it may list a market the script refuses, never the other way
-- round. (A number too small for a double, such as 1e-400, reads as 0 there:
-- so a bound at 0 is taken 1e-300 wide here.)
--
-- Quietest markets first (fewest traders, longest since a bet). The id
-- column is what goes in the allowlist file, one id a line.
--
-- It reads the tables as the wave 1 query does
-- (convert-mc-to-cpmm-multi-2-eligible.sql): contracts by outcome type, close
-- time and resolution time, then each candidate's answers, limit orders and
-- liquidity provisions by their contract id.
with
  open_markets as (
    select
      c.id,
      c.slug,
      c.question,
      c.data ->> 'creatorUsername' as creator_username,
      c.unique_bettor_count as traders,
      c.last_bet_time,
      c.close_time,
      (c.data ->> 'totalLiquidity')::numeric as total_liquidity,
      (c.data ->> 'subsidyPool')::numeric as pending_liquidity,
      c.data -> 'answers' as cached_answers
    from
      contracts c
    where
      c.outcome_type = 'MULTIPLE_CHOICE'
      -- The one place this tool's SQL tells the two mechanisms apart: it
      -- lists the markets still on the first one. Everything else that
      -- filters multiple choice markets uses MULTI_CPMM_MECHANISMS_SQL
      -- (common/src/contract.ts), which covers both.
      and c.mechanism = 'cpmm-multi-1'
      and c.data ->> 'mechanism' = c.mechanism
      and c.token = 'MANA'
      -- Any value counts as a twin, an empty one too.
      and c.data ->> 'siblingContractId' is null
      -- Unset or null reads as none, as the app reads it.
      and coalesce(jsonb_typeof(c.data -> 'specialLiquidityPerAnswer'), 'null') = 'null'
      and jsonb_typeof(c.data -> 'subsidyPool') = 'number'
      -- getContract only gives the handlers the market's answers when its
      -- data has this array.
      and jsonb_typeof(c.data -> 'answers') = 'array'
      and coalesce(c.deleted, false) = false
      -- data.deleted a JSON boolean or unset: the app reads a string "false"
      -- as true.
      and coalesce(jsonb_typeof(c.data -> 'deleted'), 'boolean') = 'boolean'
      and c.resolution_time is null
      and c.resolution is null
      -- isResolved false or unset: the app reads a string "false" as true.
      and coalesce(c.data -> 'isResolved', 'null'::jsonb) in ('false'::jsonb, 'null'::jsonb)
      and (
        c.close_time is null
        or c.close_time > now()
      )
      -- A JSON boolean, or unset or null, which read as independent, as the
      -- app reads them. Anything else reads as one kind here and the other
      -- in the app (a string "false" casts to false, and is true to the
      -- app), and isn't cast: a string that names no boolean would fail the
      -- query.
      and coalesce(jsonb_typeof(c.data -> 'shouldAnswersSumToOne'), 'null') in ('boolean', 'null')
      and not case
        when jsonb_typeof(c.data -> 'shouldAnswersSumToOne') = 'boolean' then (c.data ->> 'shouldAnswersSumToOne')::boolean
        else false
      end
  )
select
  m.id,
  m.slug,
  m.question,
  m.creator_username,
  s.answers,
  s.open_answers,
  s.answers - s.open_answers as resolved_answers,
  m.traders,
  round(m.total_liquidity, 2) as total_liquidity,
  round(m.pending_liquidity, 2) as market_pending_liquidity,
  round(s.open_pending_liquidity, 2) as answers_pending_liquidity,
  s.answers_with_pending,
  m.last_bet_time,
  m.close_time,
  o.resting_orders,
  l.providers,
  -- Open answers cpmm-multi-2 won't deepen until they are back within
  -- 1%-99%: liquidity added to them waits as their pending liquidity.
  s.open_answers - s.open_taking_liquidity as answers_outside_1_99,
  round(s.min_prob, 6) as min_prob,
  round(s.max_prob, 6) as max_prob
from
  open_markets m
  -- One market's answers at a time, by answer_contract_id. An answer is open
  -- while it has no resolution, as the app reads it.
  cross join lateral (
    select
      count(*) as answers,
      count(*) filter (
        where
          coalesce(a.resolution, '') = ''
      ) as open_answers,
      count(*) filter (
        where
          a.is_other
      ) as others,
      -- A resolution and a resolution time that don't agree, or a
      -- resolution that is the empty string: payouts, settlement and the
      -- drizzle would count different answers open. A resolution time at
      -- the epoch too: settlement reads it as unset. And one the script
      -- reads as NaN: 'infinity', or a date past JavaScript's range
      -- (8.64e15 ms either side of the epoch; a second's margin keeps the
      -- query from dropping a market the script takes).
      count(*) filter (
        where
          a.resolution = ''
          or (a.resolution is null) <> (a.resolution_time is null)
          or a.resolution_time = to_timestamp(0)
          or not isfinite(a.resolution_time)
          or abs(extract(epoch from a.resolution_time)) > 8.64e12 + 1
      ) as inconsistent_resolutions,
      -- A pool side, open or resolved, that is missing or below
      -- CONVERSION_MIN_POOL_SIDE: an unresolved answer is priced from it.
      count(*) filter (
        where
          not coalesce(
            a.pool_yes >= 1e-300 * (1 - 1e-12)
            and a.pool_no >= 1e-300 * (1 - 1e-12),
            false
          )
      ) as unsound_pools,
      -- An increment of a null balance stays null, so liquidity added to
      -- such an answer would be lost.
      count(*) filter (
        where
          a.subsidy_pool is null
          or a.total_liquidity is null
      ) as null_balances,
      -- cpmm-multi-1 prices every answer at p = 0.5 whatever this holds;
      -- cpmm-multi-2 would price it at this, read as the app reads it, as a
      -- double: anything a double reads as 0.5 is within 1e-16 of it. Compared
      -- as a decimal, since a cast of 1e-400 to a double fails the query.
      count(*) filter (
        where
          abs(a.p - 0.5) > 1e-15
      ) as answers_not_at_half_p,
      -- Pool sides so deep that small liquidity adds wouldn't change them
      -- (CONVERSION_MAX_POOL_SIDE).
      coalesce(
        max(greatest(a.pool_yes, a.pool_no)) filter (
          where
            coalesce(a.resolution, '') = ''
        ),
        0
      ) as max_pool_side,
      -- A resolved answer's, past which the market drizzle holds the
      -- market's pending liquidity (LIQUIDITY_MAGNITUDE_LIMIT).
      coalesce(
        max(greatest(a.pool_yes, a.pool_no)) filter (
          where
            coalesce(a.resolution, '') <> ''
        ),
        0
      ) as max_resolved_pool_side,
      coalesce(min(a.subsidy_pool), 0) as min_answer_pending_liquidity,
      coalesce(
        max(a.subsidy_pool) filter (
          where
            coalesce(a.resolution, '') = ''
        ),
        0
      ) as max_open_pending_liquidity,
      coalesce(
        sum(a.subsidy_pool) filter (
          where
            coalesce(a.resolution, '') = ''
        ),
        0
      ) as open_pending_liquidity,
      count(*) filter (
        where
          coalesce(a.resolution, '') = ''
          and a.subsidy_pool > 0
      ) as answers_with_pending,
      -- An open answer whose stored probability is not its pool's (a
      -- resolved one's is its resolution's), or is below 0 or above 1. At
      -- p = 0.5 an answer's probability is NO / (YES + NO).
      count(*) filter (
        where
          coalesce(a.resolution, '') = ''
          and (
            not coalesce(
              abs(a.prob - a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) <= 0.000001 + 1e-12,
              false
            )
            -- As a double reads it: -1e-400 reads as -0, 1.00000000000000001
            -- as 1, so these bounds are a hair wider than the script's.
            or not coalesce(a.prob >= -1e-323 and a.prob <= 1 + 2e-16, false)
          )
      ) as stored_prob_mismatches,
      min(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) filter (
        where
          coalesce(a.resolution, '') = ''
      ) as min_prob,
      max(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) filter (
        where
          coalesce(a.resolution, '') = ''
      ) as max_prob,
      count(*) filter (
        where
          coalesce(a.resolution, '') = ''
          and a.pool_no / nullif(a.pool_yes + a.pool_no, 0) between 0.01 - 1e-12 and 0.99 + 1e-12
      ) as open_taking_liquidity
    from
      answers a
    where
      a.contract_id = m.id
  ) s
  -- Its limit orders neither filled nor cancelled, expired or not, by
  -- contract_bets_contract_limit_orders.
  cross join lateral (
    select
      count(*) as resting_orders
    from
      contract_bets b
    where
      b.contract_id = m.id
      and b.is_filled = false
      and b.is_cancelled = false
  ) o
  -- Its liquidity provisions, by contract_liquidity_pkey.
  cross join lateral (
    select
      count(*) as providers
    from
      contract_liquidity cl
    where
      cl.contract_id = m.id
  ) l
where
  s.answers >= 2
  and s.open_answers >= 1
  and s.others = 0
  and s.inconsistent_resolutions = 0
  and s.unsound_pools = 0
  and s.null_balances = 0
  and s.answers_not_at_half_p = 0
  and s.max_pool_side <= 10000000 * (1 + 1e-12)
  and s.max_resolved_pool_side <= 1000000000 * (1 + 1e-12)
  and s.min_answer_pending_liquidity >= -1e-300
  and s.max_open_pending_liquidity <= 10000000 * (1 + 1e-12)
  and s.stored_prob_mismatches = 0
  and m.pending_liquidity >= -1e-300
  and m.pending_liquidity <= 10000000 * (1 + 1e-12)
  -- Every answer the cached copy names has a string id, and is a live one.
  and not exists (
    select
      1
    from
      jsonb_array_elements(m.cached_answers) e
    where
      jsonb_typeof(e -> 'id') is distinct from 'string'
  )
  and not exists (
    select
      1
    from
      jsonb_array_elements(m.cached_answers) e
    where
      not exists (
        select
          1
        from
          answers a
        where
          a.contract_id = m.id
          and a.id = e ->> 'id'
      )
  )
order by
  m.traders,
  m.last_bet_time nulls first,
  m.id;

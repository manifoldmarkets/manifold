-- The markets wave 1 of the cpmm-multi-2 conversion can take: open cpmm-multi-1
-- multiple choice mana markets whose answers sum to one, with 2 answers or
-- more, none of them resolved or outside 0.0001%-99.9999%
-- (CONVERSION_MIN_ANSWER_PROB), no pool side above 1e7, p 0.5 as a double, no resting limit orders, no sweepstakes twin, a subsidyPool on
-- record and not dust (under 0.01), no answer pending of its own, liquidity
-- provisions on record, a cached answers array of string ids naming only live
-- answers, no null answer balances, and one Other answer where answers can be
-- added. See dev-docs/cpmm-multi-2-conversion.md.
--
-- Wave 2 takes markets with resting limit orders too (the script run with
-- --allow-resting-orders): set with_resting_orders below to true, and the
-- query lists them as well, with how many orders each has in resting_orders.
--
-- Wave 3, markets whose answers don't sum to one, has its own query:
-- convert-mc-to-cpmm-multi-2-eligible-independent.sql.
--
-- Read-only. It lists candidates for an allowlist; it decides nothing. The
-- script (backend/scripts/convert-mc-to-cpmm-multi-2.ts) checks every market
-- again, on its own, in a dry run and under a lock before it converts, and
-- makes checks this query doesn't: that the providers' shares of the pools
-- are sound, that every payout is a finite number, that resolution would pay
-- the providers what the pools hold, and that adding liquidity the
-- cpmm-multi-2 way holds every price and loses nothing. Its bounds are a
-- little wider than the script's (by 1e-12), as it works in exact decimals
-- and the script in doubles: it may list a market the script refuses, never
-- the other way round. (A number too small for a double, such as 1e-400,
-- reads as 0 there: so a bound at 0 is taken 1e-300 wide here.)
--
-- Quietest markets first (fewest traders, longest since a bet), so the first
-- rows are the safest to start with. The id column is what goes in the
-- allowlist file, one id a line.
--
-- How it reads the tables: contracts by outcome type, close time and
-- resolution time (contracts_outcome_type_not_binary, contracts_close_time,
-- contracts_resolution_time), then, for each market that passes, its answers
-- (answer_contract_id), its limit orders (contract_bets_contract_limit_orders)
-- and its liquidity provisions (contract_liquidity_pkey). It never scans
-- contract_bets, answers or contract_liquidity as a whole. About 0.4 s on dev
-- for 245 candidate markets, from a cold cache.
with
  settings as (
    select
      -- false: wave 1, no market with a resting limit order. true: wave 2,
      -- those too (run the script with --allow-resting-orders).
      false as with_resting_orders
  ),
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
      -- Unset or empty reads as disabled, as answer creation reads it.
      coalesce(nullif(c.data ->> 'addAnswersMode', ''), 'DISABLED') as add_answers_mode,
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
      -- Before #4414, resolution paid the liquidity providers of a market
      -- with no subsidyPool nothing; the script still refuses these.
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
      -- A JSON boolean true. Anything else but a boolean reads as one kind
      -- here and the other in the app, and isn't cast: a string that names
      -- no boolean would fail the query.
      and case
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
  m.traders,
  round(m.total_liquidity, 2) as total_liquidity,
  round(m.pending_liquidity + s.answers_pending_liquidity, 2) as pending_liquidity,
  m.last_bet_time,
  m.close_time,
  o.resting_orders,
  m.add_answers_mode,
  s.others > 0 as has_other,
  round(s.min_prob, 6) as min_prob,
  round(s.max_prob, 6) as max_prob,
  -- Kept exact: a miss under a double's range (2e-400) would fail a cast to
  -- float8 and with it the whole query.
  s.prob_sum - 1 as prob_sum_error
from
  open_markets m
  -- One market's answers at a time, by answer_contract_id.
  cross join lateral (
    select
      count(*) as answers,
      count(*) filter (
        where
          a.is_other
      ) as others,
      count(*) filter (
        where
          a.resolution is not null
          or a.resolution_time is not null
      ) as resolved_answers,
      -- A pool side that is missing, zero or negative.
      count(*) filter (
        where
          not coalesce(
            a.pool_yes > 0
            and a.pool_no > 0,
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
      max(greatest(a.pool_yes, a.pool_no)) as max_pool_side,
      -- Pending liquidity of an answer's own, which wave 1 doesn't take.
      count(*) filter (
        where
          a.subsidy_pool > 1e-300
      ) as answers_with_pending,
      -- At p = 0.5 an answer's probability is NO / (YES + NO).
      min(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) as min_prob,
      max(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) as max_prob,
      sum(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) as prob_sum,
      max(
        abs(a.prob - a.pool_no / nullif(a.pool_yes + a.pool_no, 0))
      ) as max_stored_prob_error,
      -- Stored probabilities below 0 or above 1 (stored_prob_out_of_range),
      -- as a double reads them: -1e-400 reads as -0 and 1.00000000000000001
      -- as 1, so the bounds are a hair wide, never narrower than the
      -- script's.
      count(*) filter (
        where
          not coalesce(a.prob >= -1e-323 and a.prob <= 1 + 2e-16, false)
      ) as stored_probs_out_of_range,
      -- Answers cpmm-multi-2 can add liquidity to: those within 1%-99%.
      count(*) filter (
        where
          a.pool_no / nullif(a.pool_yes + a.pool_no, 0) between 0.01 - 1e-12 and 0.99 + 1e-12
      ) as answers_taking_liquidity,
      coalesce(min(a.subsidy_pool), 0) as min_answer_pending_liquidity,
      coalesce(sum(a.subsidy_pool), 0) as answers_pending_liquidity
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
where
  s.answers >= 2
  and s.resolved_answers = 0
  and s.unsound_pools = 0
  and s.null_balances = 0
  and s.answers_not_at_half_p = 0
  and s.min_prob >= 0.000001 - 1e-12
  and s.max_prob <= 0.999999 + 1e-12
  and s.answers_taking_liquidity > 0
  and abs(s.prob_sum - 1) <= 0.000001 + 1e-12
  and s.max_stored_prob_error <= 0.000001 + 1e-12
  and s.stored_probs_out_of_range = 0
  and m.pending_liquidity >= -1e-300
  -- Dust the drizzle can't add soundly (CONVERSION_MIN_PENDING).
  and not (
    m.pending_liquidity > 1e-300
    and m.pending_liquidity < 0.01 - 1e-12
  )
  -- More pending than the pools can take without rounding
  -- (CONVERSION_MAX_POOL_SIDE).
  and m.pending_liquidity <= 10000000 * (1 + 1e-12)
  and s.min_answer_pending_liquidity >= -1e-300
  and s.answers_with_pending = 0
  and s.max_pool_side <= 10000000 * (1 + 1e-12)
  and (
    m.add_answers_mode = 'DISABLED'
    or s.others = 1
  )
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
  -- Someone for resolution to pay the pools to.
  and exists (
    select
      1
    from
      contract_liquidity l
    where
      l.contract_id = m.id
  )
  -- No resting limit order, unless this is wave 2.
  and (
    o.resting_orders = 0
    or (
      select
        with_resting_orders
      from
        settings
    )
  )
order by
  m.traders,
  m.last_bet_time nulls first,
  m.id;

-- The markets wave 1 of the cpmm-multi-2 conversion can take: open cpmm-multi-1
-- multiple choice mana markets whose answers sum to one, with 2 to 50 answers,
-- none of them resolved or outside 0.01%-99.99%, no resting limit orders, no
-- sweepstakes twin, and a subsidyPool on record. See
-- dev-docs/cpmm-multi-2-conversion.md.
--
-- Read-only. It lists candidates for an allowlist; it decides nothing. The
-- script (backend/scripts/convert-mc-to-cpmm-multi-2.ts) checks every market
-- again, on its own, in a dry run and under a lock before it converts, and
-- makes one check this query can't: that adding liquidity the cpmm-multi-2 way
-- holds every price and loses nothing.
--
-- Quietest markets first (fewest traders, longest since a bet), so the first
-- rows are the safest to start with. The id column is what goes in the
-- allowlist file, one id a line.
--
-- How it reads the tables: contracts by outcome type, close time and
-- resolution time (contracts_outcome_type_not_binary, contracts_close_time,
-- contracts_resolution_time), then, for each market that passes, its answers
-- (answer_contract_id) and its limit orders
-- (contract_bets_contract_limit_orders). It never scans contract_bets or
-- answers as a whole. About 0.25 s on dev for 245 candidate markets.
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
      c.data ->> 'addAnswersMode' as add_answers_mode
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
      and c.data ->> 'siblingContractId' is null
      -- Resolution reads a missing subsidyPool as it is, and pays the
      -- market's liquidity providers nothing; the script refuses these.
      and jsonb_typeof(c.data -> 'subsidyPool') = 'number'
      and coalesce(c.deleted, false) = false
      and c.resolution_time is null
      and c.resolution is null
      and coalesce((c.data ->> 'isResolved')::boolean, false) = false
      and (
        c.close_time is null
        or c.close_time > now()
      )
      and coalesce((c.data ->> 'shouldAnswersSumToOne')::boolean, false)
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
  0 as resting_orders,
  m.add_answers_mode,
  s.has_other,
  round(s.min_prob, 6) as min_prob,
  round(s.max_prob, 6) as max_prob,
  (s.prob_sum - 1)::float8 as prob_sum_error
from
  open_markets m
  -- One market's answers at a time, by answer_contract_id.
  cross join lateral (
    select
      count(*) as answers,
      coalesce(bool_or(a.is_other), false) as has_other,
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
      -- cpmm-multi-1 prices every answer at p = 0.5 whatever this holds;
      -- cpmm-multi-2 would price it at this.
      count(*) filter (
        where
          a.p <> 0.5
      ) as answers_not_at_half_p,
      -- At p = 0.5 an answer's probability is NO / (YES + NO).
      min(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) as min_prob,
      max(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) as max_prob,
      sum(a.pool_no / nullif(a.pool_yes + a.pool_no, 0)) as prob_sum,
      max(
        abs(a.prob - a.pool_no / nullif(a.pool_yes + a.pool_no, 0))
      ) as max_stored_prob_error,
      -- Answers cpmm-multi-2 can add liquidity to: those within 1%-99%.
      count(*) filter (
        where
          a.pool_no / nullif(a.pool_yes + a.pool_no, 0) between 0.01 and 0.99
      ) as answers_taking_liquidity,
      coalesce(min(a.subsidy_pool), 0) as min_answer_pending_liquidity,
      coalesce(sum(a.subsidy_pool), 0) as answers_pending_liquidity
    from
      answers a
    where
      a.contract_id = m.id
  ) s
where
  s.answers between 2 and 50
  and s.resolved_answers = 0
  and s.unsound_pools = 0
  and s.answers_not_at_half_p = 0
  and s.min_prob >= 0.0001
  and s.max_prob <= 0.9999
  and s.answers_taking_liquidity > 0
  and abs(s.prob_sum - 1) <= 0.000001
  and s.max_stored_prob_error <= 0.000001
  and m.pending_liquidity >= 0
  and s.min_answer_pending_liquidity >= 0
  -- No limit order neither filled nor cancelled, expired or not.
  and not exists (
    select
      1
    from
      contract_bets b
    where
      b.contract_id = m.id
      and b.is_filled = false
      and b.is_cancelled = false
  )
order by
  m.traders,
  m.last_bet_time nulls first,
  m.id;

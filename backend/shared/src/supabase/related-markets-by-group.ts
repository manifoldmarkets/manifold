// Open public markets that share a topic with the market, most important
// first. The topic's markets are collected first (`materialized` holds the
// planner to that) and then looked up by id. Left to itself the planner walks
// every market in importance order checking each for a shared topic, which
// took 4.6 s for a market in a small topic.
//
// The old query ran once for other creators and once for the same creator.
// Joining the source and checking the comparison keeps out missing markets
// and null creators as before. The comparison in `distinct on` keeps one
// market per half when a score and slug are shared.
export const RELATED_MARKETS_BY_GROUP_SQL = `
  with candidates as materialized (
    select distinct gc.contract_id
    from group_contracts gc
    where gc.group_id in (
      select group_id
      from group_contracts
      where contract_id = $1
    )
  )
  select distinct on (
      other_contracts.importance_score,
      other_contracts.slug,
      (other_contracts.creator_id = source.creator_id)
    )
    other_contracts.data
  from contracts as source
    join candidates on true
    join contracts as other_contracts
      on other_contracts.id = candidates.contract_id
  where source.id = $1
    and other_contracts.id != $1
    and (other_contracts.creator_id = source.creator_id) is not null
    and other_contracts.resolution_time is null
    and other_contracts.visibility = 'public'
    and other_contracts.deleted = false
    and (
      other_contracts.close_time > now()
      or (
        other_contracts.mechanism = 'perp'
        and other_contracts.close_time is null
      )
    )
  order by
    other_contracts.importance_score desc,
    other_contracts.slug,
    (other_contracts.creator_id = source.creator_id)
  offset $3 limit $2
`

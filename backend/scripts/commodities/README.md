# Optional oil and gasoline ladders

The commodities page works without these markets. Tod decides whether to open them. The levels and 75%, 50%, 25% opening odds are proposals. The page never imports outside prices.

Review the six questions and rules in `create.ts`. The resolution references are EIA’s [daily WTI series](https://www.eia.gov/dnav/pet/hist/RWTCD.htm) and [weekly regular gasoline series](https://www.eia.gov/dnav/pet/hist/LeafHandler.ashx?n=PET&s=EMM_EPMR_PTE_NUS_DPG&f=W). Check the date, units, availability and thresholds before opening. Check for equivalent markets under other IDs too.

Run from `backend/scripts`. Both commands are offline.

```sh
npx ts-node --transpile-only commodities/create.ts
npx ts-node --transpile-only commodities/create.test.ts
```

## Creation by Tod

Only after approval, use a fresh house account key in `MANIFOLD_API_KEY`. The full budget is M6,000. The script checks the account and requires the full balance even on a partial rerun.

```sh
npx ts-node --transpile-only commodities/create.ts --env prod --creator-username ManifoldAI --max-mana 6000 --apply
```

**All six markets stay unlisted.** Check each market’s account, question, rules, opening odds, topics and close time on site before publishing manually. If interrupted, check the reserved IDs on site before rerunning. Keep the same IDs. Existing markets with the same account and question are skipped, including any with changed rules. No automatic edits or publication.

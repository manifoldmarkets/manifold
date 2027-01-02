export type LiquidityProvision = {
  id: string
  userId: string
  contractId: string
  createdTime: number
  isAnte?: boolean
  // WARNING: answerId is not properly set on most LP's. It is not set on initial MC LP's even if the
  // contract has multiple answers. Furthermore, it's only set on answers added after the question was created
  // (after this commit), and house subsidies.
  answerId?: string
  fundedByAnswerHold?: true
  // On an independent multiple choice market, liquidity added to the whole
  // market (no answerId) is split equally among the answers open when it's
  // added, as each one's pending subsidy. These are those answers. Provisions
  // made before this was recorded don't have it.
  answerIds?: string[]
  amount: number // Ṁ quantity
  // LP shares (ownership units of the market's liquidity, not YES or NO
  // shares) this row adds to its provider's holding, or, negative, takes
  // from it. An add starts at 0 and is issued shares as the drizzle puts it
  // into the pools, at what the pools are worth then; a withdrawal's row
  // takes off the shares it paid out. Rows without it count their amount.
  // Only on markets that keep LP shares (usesLpUnits in contract.ts).
  shares?: number
  // The part of this add still waiting to go into the pools: its provider's
  // own, which comes back to them whole on a withdrawal and at resolution.
  // The drizzle lowers it as it puts the add in, a withdrawal as it returns
  // it.
  pending?: number
  // The parts of this add the drizzle has put into the pools (a quarter of
  // the amount on each run), and the LP shares each was issued.
  deploys?: { time: number; amount: number; shares: number }[]
  // On a withdrawal's return of this provider's share: who withdrew it
  withdrawnBy?: string
  // On the rows a sports kickoff withdrawal writes: the action it ran for
  // (removeContractLiquidityInTx refuses a second withdrawal with the same
  // key on the market).
  kickoffActionKey?: string

  /** @deprecated change in constant k after provision*/
  liquidity?: number

  // For cpmm-1:
  pool?: { [outcome: string]: number } // pool shares before provision
}

import { useState } from 'react'
import { APIError } from 'common/api/utils'
import type { UserEntitlement } from 'common/shop/types'
import { SupporterTier } from 'common/supporter-config'

export function getChangedPrice(
  error: unknown,
  field: 'price' | 'total' = 'price'
) {
  if (!(error instanceof APIError) || error.code !== 409) return
  const { details } = error
  if (!details || typeof details !== 'object') return
  const price =
    field === 'price' && 'price' in details
      ? details.price
      : 'total' in details
      ? details.total
      : undefined
  if (typeof price === 'number' && Number.isFinite(price) && price >= 0)
    return price
}

export function usePurchaseQuote(liveAmount: number) {
  const [quote, setQuote] = useState<{ amount: number; repriced?: boolean }>()

  const applyPriceChange = (error: unknown) => {
    const amount = getChangedPrice(error)
    if (amount === undefined) return false
    // A late response belongs only to the quote that was submitted.
    setQuote((current) =>
      current && current === quote ? { amount, repriced: true } : current
    )
    return true
  }

  return {
    open: !!quote,
    amount: quote?.amount ?? liveAmount,
    repriced: quote?.repriced,
    capture: (amount = liveAmount) => setQuote({ amount }),
    close: () => setQuote(undefined),
    applyPriceChange,
  }
}

export type MembershipConfirmationQuote = {
  tier: SupporterTier
  updatedPrice?: number
  updatedLostCredit?: number
  quotedEntitlement?: UserEntitlement | null
}

export function getMembershipPriceChange(
  error: unknown,
  quotedEntitlement?: UserEntitlement | null
) {
  if (!(error instanceof APIError) || error.code !== 409) return
  const { details } = error
  if (!details || typeof details !== 'object' || !('price' in details)) return
  const updatedPrice = details.price
  const updatedLostCredit = 'lostCredit' in details ? details.lostCredit : 0
  const validAmount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (!validAmount(updatedPrice) || !validAmount(updatedLostCredit)) return
  return { updatedPrice, updatedLostCredit, quotedEntitlement }
}

export function useMembershipConfirmation() {
  const [quote, setQuote] = useState<MembershipConfirmationQuote>()
  return {
    quote,
    open: (tier: SupporterTier) => setQuote({ tier }),
    close: () => setQuote(undefined),
    applyPriceChange: (
      error: unknown,
      entitlement?: UserEntitlement | null
    ) => {
      const change = getMembershipPriceChange(error, entitlement)
      if (!change) return false
      setQuote((current) =>
        current && current === quote ? { ...current, ...change } : current
      )
      return true
    },
  }
}

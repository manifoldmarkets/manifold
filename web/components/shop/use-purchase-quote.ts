import { useState } from 'react'
import { APIError } from 'common/api/utils'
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

export function useMembershipConfirmation() {
  const [quote, setQuote] = useState<{
    tier: SupporterTier
    updatedPrice?: number
  }>()
  return {
    quote,
    open: (tier: SupporterTier) => setQuote({ tier }),
    close: () => setQuote(undefined),
    applyPriceChange: (error: unknown) => {
      const updatedPrice = getChangedPrice(error)
      if (updatedPrice === undefined) return false
      setQuote((current) =>
        current && current === quote ? { ...current, updatedPrice } : current
      )
      return true
    },
  }
}

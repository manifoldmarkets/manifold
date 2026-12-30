// The market sets the relationship. Rounded odds can give the wrong answer,
// and independent percentages can also happen to add up to 100%.
export function answerFormat(type: string, count: number, sumToOne: boolean) {
  if (type !== 'MULTIPLE_CHOICE') return undefined
  const kind: 'linked' | 'independent' = sumToOne ? 'linked' : 'independent'
  // Label two-answer matchups too, but keep the tour for larger markets.
  const tip = Number.isSafeInteger(count) && count > 2 ? kind : undefined
  return { kind, tip }
}

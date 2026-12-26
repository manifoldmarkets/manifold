import { add_answers_mode } from 'common/contract'

/** The number of answers the server charges for when it creates the market. */
export const getAnteAnswerCount = (
  answers: string[],
  addAnswersMode?: add_answers_mode,
  shouldAnswersSumToOne?: boolean,
  outcomeType?: string | null
) => {
  // Blank rows aren't sent.
  const baseCount = answers.filter((a) => a.trim().length > 0).length
  // For numeric and date markets the server counts an "Other" whenever the
  // answers sum to one, though they never get that answer.
  const isRange = outcomeType === 'MULTI_NUMERIC' || outcomeType === 'DATE'
  const includeOther =
    (isRange ||
      addAnswersMode === 'ONLY_CREATOR' ||
      addAnswersMode === 'ANYONE') &&
    (shouldAnswersSumToOne ?? true)

  return baseCount + (includeOther ? 1 : 0)
}

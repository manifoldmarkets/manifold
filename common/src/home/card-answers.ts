import { orderBy } from 'lodash'

import { Answer } from 'common/answer'

// The open answers a Home card shows. A catch-all "Other" answer says little
// about the question, so it only fills a gap.
export function homeCardAnswers(answers: Answer[], count = 2) {
  const open = answers.filter(
    (answer) => !answer.resolution && Number.isFinite(answer.prob)
  )
  return orderBy(
    open,
    [(answer) => (answer.isOther ? 1 : 0), 'prob'],
    ['asc', 'desc']
  ).slice(0, count)
}

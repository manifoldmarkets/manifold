import { Contract } from 'common/contract'

// Reminders to resolve a closed market are counted from its close time
// (scheduler/jobs/send-market-close-emails). Moving the close time later starts
// the count over: left as it was, the creator would hear nothing after the next
// close until more reminders were due than had already been sent.
export const closeEmailsSentAfterMove = (
  contract: Contract,
  newCloseTime: number | undefined
) =>
  contract.closeEmailsSent && (newCloseTime ?? 0) > (contract.closeTime ?? 0)
    ? 0
    : undefined

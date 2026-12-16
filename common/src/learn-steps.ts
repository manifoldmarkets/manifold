import { DAY_MS } from './util/time'

// Opening a lesson can only unlock a badge. No loan, trade or paid quest
// can be completed through this API.
export const LEARN_STEPS = ['quests', 'loan-chest'] as const
export type LearnStep = (typeof LEARN_STEPS)[number]

// Shared by the Home button, starter stats and the progress endpoint.
export const LOAN_CHEST_AGE_MS = 2 * DAY_MS

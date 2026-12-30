// The create form shows a price before the server has counted anything. Create
// markets with the server's own code and compare what it charges.
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('api/helpers/on-create-market', () => ({}))
jest.mock('shared/utils', () => ({
  isProd: () => false,
  htmlToRichText: () => ({ type: 'doc', content: [] }),
  log: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: { as: { format: () => 'insert contract' } },
}))
jest.mock('shared/helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: (run: () => Promise<unknown>) => run() },
}))
jest.mock('shared/helpers/ai-close-date', () => ({}))
jest.mock('shared/supabase/contracts', () => ({}))
jest.mock('shared/supabase/utils', () => ({
  bulkInsertQuery: () => 'insert answers',
}))
jest.mock('shared/supabase/answers', () => ({ answerToRow: jest.fn() }))
jest.mock('shared/tiptap', () => ({
  anythingToRichText: () => ({ type: 'doc', content: [] }),
}))
jest.mock('shared/create-contract-helpers', () => ({
  generateAntes: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/update-group-contracts-internal', () => ({}))
jest.mock('shared/helpers/topic-matching', () => ({}))
jest.mock('shared/websockets/helpers', () => ({}))

import { createMarketHelper } from 'api/create-market'
import { AuthedUser } from 'api/helpers/endpoint'
import { getAnte } from 'common/economy'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { getAnteAnswerCount } from '../../../web/components/new-contract/utils/get-ante-answer-count'

const tx = {
  multi: async (sql: string) =>
    sql.includes('select * from users')
      ? [[{ id: 'alice', name: 'Alice', balance: 1e6, data: {} }], []]
      : [[], []],
}
jest.mocked(createSupabaseDirectClient).mockReturnValue({
  tx: (run: (t: typeof tx) => unknown) => run(tx),
} as unknown as ReturnType<typeof createSupabaseDirectClient>)

type Form = {
  outcomeType: 'MULTIPLE_CHOICE' | 'MULTI_NUMERIC' | 'DATE' | 'POLL'
  addAnswersMode: 'DISABLED' | 'ONLY_CREATOR' | 'ANYONE'
  sumsToOne: boolean
}
// Every combination: after a change of type the form can still have the last
// type's setting for adding answers.
const forms = (
  ['MULTIPLE_CHOICE', 'MULTI_NUMERIC', 'DATE', 'POLL'] as const
).flatMap((outcomeType) =>
  (['DISABLED', 'ONLY_CREATOR', 'ANYONE'] as const).flatMap((addAnswersMode) =>
    [true, false].map(
      (sumsToOne): Form => ({ outcomeType, addAnswersMode, sumsToOne })
    )
  )
)

test.each(forms)(
  '$outcomeType, adding answers $addAnswersMode, sums to one $sumsToOne: the form shows what is charged',
  async ({ outcomeType, addAnswersMode, sumsToOne }) => {
    for (const liquidityTier of [100, 1000, 10_000]) {
      for (const named of [2, 3, 4, 5, 8, 12]) {
        const answers = Array.from({ length: named }, (_, i) => `Answer ${i}`)
        const rows = ['', ...answers, '  ']
        const count = getAnteAnswerCount(
          rows,
          addAnswersMode,
          sumsToOne,
          outcomeType
        )

        // As the form sends it: without the blank rows.
        jest.mocked(runTxnOutsideBetQueue).mockClear()
        await createMarketHelper(
          {
            question: 'Which will it be?',
            outcomeType,
            answers,
            midpoints: answers.map((_, i) => i),
            unit: 'points',
            timezone: 'America/Los_Angeles',
            addAnswersMode:
              outcomeType === 'MULTIPLE_CHOICE' ? addAnswersMode : 'DISABLED',
            shouldAnswersSumToOne: sumsToOne,
            closeTime: Date.now() + 1e9,
            visibility: 'public',
            liquidityTier,
          } as Parameters<typeof createMarketHelper>[0],
          { uid: 'alice' } as AuthedUser
        )
        const [[, txn]] = jest.mocked(runTxnOutsideBetQueue).mock.calls
        expect({
          named,
          liquidityTier,
          price: getAnte(outcomeType, count, liquidityTier),
        }).toEqual({ named, liquidityTier, price: txn.amount })
      }
    }
  }
)

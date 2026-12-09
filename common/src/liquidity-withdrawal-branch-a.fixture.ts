// What branch A's withdrawal (backend/api/src/remove-liquidity.ts at
// f23df8fb0, on that commit's common/) does with each of these states:
// captured by running its arithmetic there, and kept as the expected values
// of a market that keeps no LP shares (liquidity-withdrawal-plan.test.ts).
// `expected.error` names the refusal; `emptiesPending` is whether it set
// pending liquidity to 0 outright rather than taking the amount off it.
export const BRANCH_A_WITHDRAWALS = [
  {
    name: 'binary, pending only, two providers',
    linked: false,
    pool: {
      YES: 1000,
      NO: 1000,
    },
    p: 0.5,
    subsidyPool: 400,
    rows: [
      ['alice', 1000],
      ['bob', 400],
    ],
    uid: 'alice',
    amount: 300,
    expected: {
      takeFromPending: 300,
      takeFromPool: 0,
      emptiesPending: false,
      rows: [
        {
          userId: 'alice',
          amount: -214.28571428571428,
        },
        {
          userId: 'bob',
          amount: -85.71428571428571,
        },
      ],
    },
  },
  {
    name: 'binary, pending and the pool, three providers and a past withdrawal',
    linked: false,
    pool: {
      YES: 900,
      NO: 2100,
    },
    p: 0.5,
    subsidyPool: 400,
    rows: [
      ['alice', 1000],
      ['bob', 1500],
      ['carol', 600],
      ['carol', -100],
    ],
    uid: 'alice',
    amount: 1100,
    expected: {
      takeFromPending: 400,
      takeFromPool: 700,
      emptiesPending: true,
      pool: {
        YES: 200,
        NO: 1400,
      },
      p: 0.24999999999999994,
      rows: [
        {
          userId: 'alice',
          amount: -366.66666666666663,
        },
        {
          userId: 'bob',
          amount: -550,
        },
        {
          userId: 'carol',
          amount: -183.33333333333331,
        },
      ],
    },
  },
  {
    name: 'binary, all of pending exactly',
    linked: false,
    pool: {
      YES: 1234.5,
      NO: 987.25,
    },
    p: 0.37,
    subsidyPool: 123.45,
    rows: [
      ['alice', 1100.5],
      ['bob', 23.45],
      ['carol', 0.33],
    ],
    uid: 'alice',
    amount: 123.45,
    expected: {
      takeFromPending: 123.45,
      takeFromPool: 0,
      emptiesPending: true,
      rows: [
        {
          userId: 'alice',
          amount: -120.83887021026791,
        },
        {
          userId: 'bob',
          amount: -2.5748945992101615,
        },
        {
          userId: 'carol',
          amount: -0.036235190521934045,
        },
      ],
    },
  },
  {
    name: 'binary, a provider who took out more than they put in',
    linked: false,
    pool: {
      YES: 5000,
      NO: 3000,
    },
    p: 0.6,
    subsidyPool: 0,
    rows: [
      ['alice', 100],
      ['bob', 1000],
      ['alice', -1000],
      ['dan', 2500.75],
    ],
    uid: 'bob',
    amount: 777.77,
    expected: {
      takeFromPending: 0,
      takeFromPool: 777.77,
      emptiesPending: true,
      pool: {
        YES: 4222.23,
        NO: 2222.23,
      },
      p: 0.6309959239398913,
      rows: [
        {
          userId: 'bob',
          amount: -222.17239163036493,
        },
        {
          userId: 'dan',
          amount: -555.597608369635,
        },
      ],
    },
  },
  {
    name: 'binary, odd decimals',
    linked: false,
    pool: {
      YES: 3141.59,
      NO: 2718.28,
    },
    p: 0.4321,
    subsidyPool: 17.17,
    rows: [
      ['alice', 0.1],
      ['alice', 0.2],
      ['bob', 0.7],
      ['carol', 1999.99],
      ['alice', 333.33],
    ],
    uid: 'alice',
    amount: 1234.56,
    expected: {
      takeFromPending: 17.17,
      takeFromPool: 1217.3899999999999,
      emptiesPending: true,
      pool: {
        YES: 1924.2000000000003,
        NO: 1500.8900000000003,
      },
      p: 0.457709784447797,
      rows: [
        {
          userId: 'alice',
          amount: -176.4480674457658,
        },
        {
          userId: 'bob',
          amount: -0.3702114534425442,
        },
        {
          userId: 'carol',
          amount: -1057.7417211007914,
        },
      ],
    },
  },
  {
    name: 'binary, refused: all of the net total',
    linked: false,
    pool: {
      YES: 5000,
      NO: 5000,
    },
    p: 0.5,
    subsidyPool: 0,
    rows: [
      ['alice', 1000],
      ['bob', 500],
    ],
    uid: 'alice',
    amount: 1500,
    expected: {
      error: 'net-total',
      netTotal: 1500,
    },
  },
  {
    name: 'binary, refused: under the floor',
    linked: false,
    pool: {
      YES: 600,
      NO: 150,
    },
    p: 0.5,
    subsidyPool: 10,
    rows: [['alice', 1000]],
    uid: 'alice',
    amount: 70,
    expected: {
      error: 'Remaining liquidity too low',
    },
  },
  {
    name: 'binary, refused: no liquidity of their own',
    linked: false,
    pool: {
      YES: 600,
      NO: 600,
    },
    p: 0.5,
    subsidyPool: 10,
    rows: [['bob', 1000]],
    uid: 'alice',
    amount: 5,
    expected: {
      error: "You don't have any liquidity in this market to withdraw",
    },
  },
  {
    name: 'linked, pending only',
    linked: true,
    subsidyPool: 250.5,
    rows: [
      ['alice', 1000],
      ['bob', 250.5],
    ],
    uid: 'alice',
    amount: 200,
    expected: {
      takeFromPending: 200,
      takeFromPool: 0,
      emptiesPending: false,
      rows: [
        {
          userId: 'alice',
          amount: -159.93602558976409,
        },
        {
          userId: 'bob',
          amount: -40.0639744102359,
        },
      ],
    },
  },
  {
    name: 'linked, all pending',
    linked: true,
    subsidyPool: 250.5,
    rows: [
      ['alice', 1000],
      ['bob', 250.5],
    ],
    uid: 'alice',
    amount: 250.5,
    expected: {
      takeFromPending: 250.5,
      takeFromPool: 0,
      emptiesPending: true,
      rows: [
        {
          userId: 'alice',
          amount: -200.31987205117954,
        },
        {
          userId: 'bob',
          amount: -50.18012794882047,
        },
      ],
    },
  },
  {
    name: 'linked, refused: more than pending',
    linked: true,
    subsidyPool: 250.5,
    rows: [
      ['alice', 1000],
      ['bob', 250.5],
    ],
    uid: 'alice',
    amount: 251,
    expected: {
      error: 'linked-pools',
      pendingLiquidity: 250.5,
    },
  },
  // The GPT reviewer's: a lopsided pool taken down to its floor, whose
  // price and value as stored come back a hair off. Branch A pays it.
  {
    name: 'binary, a lopsided pool down to its floor',
    linked: false,
    pool: {
      YES: 1e8,
      NO: 1e7,
    },
    p: 0.9,
    subsidyPool: 0,
    rows: [['alice', 1e8]],
    uid: 'alice',
    amount: 9999900,
    expected: {
      takeFromPending: 0,
      takeFromPool: 9999900,
      emptiesPending: true,
      pool: {
        YES: 90000100,
        NO: 100,
      },
      p: 0.9999987654349946,
      rows: [
        {
          userId: 'alice',
          amount: -9999900,
        },
      ],
    },
  },
  // Lopsided enough that the price comes back 1.04e-9 off.
  {
    name: 'binary, a lopsided pool down to its floor, its price a hair off',
    linked: false,
    pool: {
      YES: 1e9,
      NO: 1e8,
    },
    p: 0.999,
    subsidyPool: 0,
    rows: [['alice', 1e9]],
    uid: 'alice',
    amount: 99999900,
    expected: {
      takeFromPending: 0,
      takeFromPool: 99999900,
      emptiesPending: true,
      pool: {
        YES: 900000100,
        NO: 100,
      },
      p: 0.9999999988877769,
      rows: [
        {
          userId: 'alice',
          amount: -99999900,
        },
      ],
    },
  },
]

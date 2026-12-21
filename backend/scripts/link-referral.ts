// Records a referral that signup missed, and pays the referrer, exactly as
// refer-user.ts would have: it sets referredByUserId on the new account and
// pays the referrer REFERRAL_AMOUNT, scaled by their tier, as a REFERRAL txn
// from the bank, then sends the usual "you referred someone" notification.
//
// Use it when someone reports that a friend signed up with their link but the
// referral didn't register. refer-user only accepts a referral within 60
// minutes of signup, so nobody can redo it from the app.
//
// Dry run by default: it prints every check and the amount it would pay, and
// writes nothing. Add --apply to write.
//
//   cd backend/scripts
//   firebase use prod
//   npx ts-node link-referral.ts <referrer> <referred user>            # dry run
//   npx ts-node link-referral.ts <referrer> <referred user> --apply    # write
//
// Options:
//   --contract <slug or id>   the market the link pointed at, if any
//   --max-age-days <n>        how old the new account may be (default 30)
//   --allow-shared-device     link even if both accounts share a first device
//                             or IP (normally a sign of an alt)
//
// An account is a user id or a username. A username matches exactly first,
// then ignoring case if exactly one account matches. "@name" means a username
// only, never an id.
//
// It refuses, and writes nothing, when: the two are the same account; either
// account is deleted or banned; the new account already has a referrer, is
// older than --max-age-days, or is older than the referrer's account; both
// share a first device or IP; or this referrer was already paid for this user.
// The checks run again on locked rows inside the write.
//
// Running it again after a successful --apply writes nothing new: it reports
// the earlier payment, and with --apply makes sure the notification exists
// (the notification has a fixed id, so it's never sent twice).

import { isIPv6 } from 'net'
import { uniq } from 'lodash'
import { runScript } from 'run-script'
import { getActiveBlockingBans } from 'common/ban-utils'
import { Contract } from 'common/contract'
import { REFERRAL_AMOUNT } from 'common/economy'
import {
  getEffectiveBonusMultiplier,
  resolveEffectiveTier,
  roundTierBonus,
} from 'common/supporter-config'
import { convertUser } from 'common/supabase/users'
import { User, UserBan } from 'common/user'
import { removeUndefinedProps } from 'common/util/object'
import { DAY_MS } from 'common/util/time'
import { trackPublicEvent } from 'shared/analytics'
import { createReferralNotification } from 'shared/create-notification'
import { getLocalEnv } from 'shared/init-admin'
import { payReferralBonus } from 'shared/referral-bonus'
import { getActiveSupporterEntitlements } from 'shared/supabase/entitlements'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { transactWithRetries } from 'shared/transact-with-retries'
import { getContractSupabase, getPrivateUser, getUser } from 'shared/utils'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'

class Refusal extends Error {}

type Args = {
  referrerHandle: string
  referredHandle: string
  contractHandle?: string
  maxAgeDays: number
  allowSharedDevice: boolean
  apply: boolean
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = []
  let contractHandle: string | undefined
  let maxAgeDays = 30
  let allowSharedDevice = false
  let apply = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--apply') apply = true
    else if (arg === '--allow-shared-device') allowSharedDevice = true
    else if (arg === '--contract') {
      contractHandle = argv[++i]
      if (!contractHandle || contractHandle.startsWith('--')) {
        throw new Refusal('--contract needs a market slug or id')
      }
    } else if (arg === '--max-age-days') maxAgeDays = Number(argv[++i])
    else if (arg.startsWith('--')) throw new Refusal(`Unknown option ${arg}`)
    else positional.push(arg)
  }
  if (positional.length !== 2) {
    throw new Refusal(
      'Usage: npx ts-node link-referral.ts <referrer> <referred user> [--contract <slug or id>] [--max-age-days <n>] [--allow-shared-device] [--apply]'
    )
  }
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) {
    throw new Refusal('--max-age-days needs a positive number')
  }
  const [referrerHandle, referredHandle] = positional
  return {
    referrerHandle,
    referredHandle,
    contractHandle,
    maxAgeDays,
    allowSharedDevice,
    apply,
  }
}

if (require.main === module) {
  runScript(async ({ pg }) => {
    try {
      await main(pg, parseArgs(process.argv.slice(2)))
    } catch (e) {
      if (e instanceof Refusal) {
        console.error(`\nREFUSED: ${e.message}\nNothing was written.`)
        process.exitCode = 1
        return
      }
      throw e
    }
  })
}

async function main(pg: SupabaseDirectClient, args: Args) {
  console.log(`Database: ${getLocalEnv()}`)
  console.log(
    args.apply ? 'Mode: APPLY (writes)\n' : 'Mode: dry run (writes nothing)\n'
  )

  const referrer = await findUser(pg, args.referrerHandle)
  const referred = await findUser(pg, args.referredHandle)
  const contract = args.contractHandle
    ? await findContract(pg, args.contractHandle)
    : undefined

  console.log(`Referrer: @${referrer.username} (${referrer.id})`)
  console.log(
    `New user: @${referred.username} (${referred.id}), signed up ${new Date(
      referred.createdTime
    ).toISOString()}`
  )
  if (contract) console.log(`Market:   ${contract.slug} (${contract.id})`)

  // Already settled at signup by this referrer: a rerun after --apply, or a
  // referral refer-user recorded itself.
  if (
    referred.referredByUserId === referrer.id &&
    referred.referralPayoutAtSignup
  ) {
    await reportSettled(pg, referrer, referred, contract, args)
    return
  }

  await checkEligibility(pg, referrer, referred, args, console.log)
  const quote = await quoteBonus(pg, referrer)
  console.log(
    `\nAll checks passed. Would record @${referrer.username} as the referrer of @${referred.username}` +
      (quote.amount > 0
        ? ` and pay @${referrer.username} M$${quote.amount} (tier ${quote.tier}, ${quote.multiplier}x M$${REFERRAL_AMOUNT}).`
        : `. The referrer's tier (${quote.tier}) earns no referral bonus, so it would pay nothing.`)
  )

  if (!args.apply) {
    console.log('\nDry run: nothing was written. Re-run with --apply to write.')
    return
  }

  const paid = await linkAndPay(pg, referrer, referred, contract, args)
  console.log(
    paid
      ? `\nCommitted: recorded the referral and paid @${referrer.username} M$${paid}.`
      : `\nCommitted: recorded the referral. Nothing paid (the referrer's tier earns no bonus).`
  )

  // After commit, like refer-user.ts. The audit event goes first: it never
  // throws. If the notification fails, re-run with --apply: it finds the
  // settled referral and only re-sends the notification.
  await trackPublicEvent(referred.id, 'Referral', {
    referredByUserId: referrer.id,
    referredByContractId: contract?.id,
    linkedByAdminScript: true,
  })
  broadcastUpdatedUser({
    id: referred.id,
    referredByUserId: referrer.id,
    referredByContractId: contract?.id,
    referralPayoutAtSignup: true,
  })
  if (paid) {
    await createReferralNotification(
      referrer.id,
      referred,
      paid.toString(),
      contract,
      'signup'
    )
  }

  const check = await pg.one<{ referred_by: string | null; paid: number }>(
    `select
       (select data->>'referredByUserId' from users where id = $2) as referred_by,
       (select coalesce(sum(amount), 0)::float from txns
         where to_id = $1 and category = 'REFERRAL'
           and data->'data'->>'referredUserId' = $2) as paid`,
    [referrer.id, referred.id]
  )
  console.log(
    `Check: @${referred.username} now has referrer ${check.referred_by}; ` +
      `REFERRAL txns to @${referrer.username} for this user total M$${check.paid}.`
  )
}

async function reportSettled(
  pg: SupabaseDirectClient,
  referrer: User,
  referred: User,
  contract: Contract | undefined,
  args: Args
) {
  console.log(
    `\nAlready done: @${referred.username} has @${referrer.username} as referrer, settled at signup.`
  )
  if (contract && contract.id !== referred.referredByContractId) {
    throw new Refusal(
      `The recorded market is ${referred.referredByContractId ?? 'none'}, not ${
        contract.id
      }. The script doesn't change a settled referral.`
    )
  }
  const payment = await pg.oneOrNone<{ amount: number; createdTime: string }>(
    `select amount::float as amount, created_time::text as "createdTime"
     from txns
     where to_id = $1 and category = 'REFERRAL'
       and data->'data'->>'referredUserId' = $2
       and data->'data'->>'bonusType' = 'signup'
     order by created_time
     limit 1`,
    [referrer.id, referred.id]
  )
  if (!payment) {
    console.log(
      `No payment on record: the referrer's tier earned nothing when it was settled.`
    )
  } else {
    console.log(
      `@${referrer.username} was paid M$${payment.amount} at ${payment.createdTime}.`
    )
    if (args.apply) {
      const recordedContract = referred.referredByContractId
        ? (await getContractSupabase(referred.referredByContractId)) ??
          undefined
        : undefined
      await createReferralNotification(
        referrer.id,
        referred,
        payment.amount.toString(),
        recordedContract,
        'signup'
      )
      console.log('Made sure the referral notification exists.')
    }
  }
  console.log('Nothing new was written.')
}

async function findUser(
  pg: SupabaseDirectClient,
  rawHandle: string
): Promise<User> {
  const usernameOnly = rawHandle.startsWith('@')
  const handle = usernameOnly ? rawHandle.slice(1) : rawHandle
  const exact = await pg.map(
    usernameOnly
      ? `select * from users where username = $1`
      : `select * from users where username = $1 or id = $1`,
    [handle],
    convertUser
  )
  if (exact.length > 1) {
    throw new Refusal(
      `"${rawHandle}" is both a username and another account's id. Use @username or the id of the one you mean.`
    )
  }
  if (exact.length === 1) {
    const user = exact[0]
    if (!usernameOnly && user.id === handle) {
      // Matched an id. Refuse if it's also another account's username,
      // ignoring case.
      const clash = await pg.oneOrNone<{ username: string }>(
        `select username from users
         where lower(username) = lower($1) and id <> $2 limit 1`,
        [handle, user.id]
      )
      if (clash) {
        throw new Refusal(
          `"${rawHandle}" is the id of @${user.username} and also matches @${clash.username} ignoring case. Put @ in front to mean the username.`
        )
      }
    }
    return user
  }
  const loose = await pg.map(
    `select * from users where lower(username) = lower($1) limit 10`,
    [handle],
    convertUser
  )
  if (loose.length === 1) {
    console.log(`"${rawHandle}" matched @${loose[0].username} ignoring case`)
    return loose[0]
  }
  if (loose.length === 0) throw new Refusal(`No account "${rawHandle}"`)
  throw new Refusal(
    `"${rawHandle}" matches ${loose.length} accounts when case is ignored (` +
      loose.map((u) => `@${u.username} ${u.id}`).join(', ') +
      '). Use the exact username or the id.'
  )
}

async function findContract(
  pg: SupabaseDirectClient,
  handle: string
): Promise<Contract> {
  const ids = uniq(
    await pg.map(
      `select id from contracts where slug = $1 or id = $1`,
      [handle],
      (r: { id: string }) => r.id
    )
  )
  if (ids.length === 0) throw new Refusal(`No market with slug or id ${handle}`)
  if (ids.length > 1) {
    throw new Refusal(
      `"${handle}" matches ${ids.length} markets (${ids.join(
        ', '
      )}). Use the id.`
    )
  }
  const contract = await getContractSupabase(ids[0])
  if (!contract) throw new Refusal(`No market with id ${ids[0]}`)
  return contract
}

async function getPriorPayment(
  pg: SupabaseDirectClient,
  referrerId: string,
  referredId: string
) {
  return await pg.oneOrNone<{ amount: number; createdTime: string }>(
    `select amount::float as amount, created_time::text as "createdTime"
     from txns
     where to_id = $1 and category = 'REFERRAL'
       and data->'data'->>'referredUserId' = $2
     order by created_time
     limit 1`,
    [referrerId, referredId]
  )
}

async function getBlockingBans(pg: SupabaseDirectClient, userId: string) {
  const bans = await pg.manyOrNone<UserBan>(
    `select * from user_bans where user_id = $1`,
    [userId]
  )
  return getActiveBlockingBans(bans)
}

// Signup stores the IP as the request gave it, so one address can be spelled
// several ways: IPv6 zero runs, IPv4-mapped IPv6, IPv4 octets with leading
// zeros.
function canonicalIp(ip: string | undefined) {
  if (!ip) return undefined
  let s = ip.trim().toLowerCase()
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    const octets = s.split('.').map(Number)
    if (octets.every((o) => o <= 255)) s = octets.join('.')
  } else if (isIPv6(s)) {
    try {
      s = new URL(`http://[${s}]`).hostname.replace(/^\[|\]$/g, '')
    } catch {
      // keep it as given
    }
    const mapped = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (mapped) {
      const hi = parseInt(mapped[1], 16)
      const lo = parseInt(mapped[2], 16)
      s = [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.')
    }
  }
  return s
}

async function checkEligibility(
  pg: SupabaseDirectClient,
  referrer: User,
  referred: User,
  args: Args,
  log: (message: string) => void
) {
  if (referrer.id === referred.id) {
    throw new Refusal('The referrer and the new user are the same account')
  }
  if (referrer.userDeleted) throw new Refusal('The referrer account is deleted')
  if (referred.userDeleted) throw new Refusal('The new account is deleted')

  // refer-user refuses referrers banned from posting. This is a manual grant,
  // so refuse any blocking ban on either side.
  for (const [who, user] of [
    ['The referrer', referrer],
    ['The new account', referred],
  ] as const) {
    const bans = await getBlockingBans(pg, user.id)
    if (user.isBannedFromPosting) bans.push('posting')
    if (bans.length > 0) {
      throw new Refusal(`${who} has an active ban (${uniq(bans).join(', ')})`)
    }
  }

  if (referred.referredByUserId || referred.referredByContractId) {
    throw new Refusal(
      `The new account already has a referrer (user ${
        referred.referredByUserId ?? 'none'
      }, market ${referred.referredByContractId ?? 'none'})`
    )
  }
  if (referred.createdTime <= referrer.createdTime) {
    throw new Refusal('The new account is older than the referrer account')
  }
  const ageDays = (Date.now() - referred.createdTime) / DAY_MS
  if (ageDays > args.maxAgeDays) {
    throw new Refusal(
      `The new account is ${ageDays.toFixed(1)} days old, over the ${
        args.maxAgeDays
      }-day limit. Pass --max-age-days to allow it.`
    )
  }

  const [referrerPrivate, referredPrivate] = await Promise.all([
    getPrivateUser(referrer.id, pg),
    getPrivateUser(referred.id, pg),
  ])
  const devices = [
    referrerPrivate?.initialDeviceToken,
    referredPrivate?.initialDeviceToken,
  ]
  const ips = [
    canonicalIp(referrerPrivate?.initialIpAddress),
    canonicalIp(referredPrivate?.initialIpAddress),
  ]
  const sameDevice = !!devices[0] && devices[0] === devices[1]
  const sameIp = !!ips[0] && ips[0] === ips[1]
  if (sameDevice || sameIp) {
    const what = [sameDevice && 'first device', sameIp && 'first IP']
      .filter(Boolean)
      .join(' and ')
    if (!args.allowSharedDevice) {
      throw new Refusal(
        `Both accounts share a ${what}, which usually means an alt. Pass --allow-shared-device if you have checked.`
      )
    }
    log(`Warning: both accounts share a ${what} (allowed by flag)`)
  } else {
    const result = (pair: (string | undefined)[]) =>
      pair.every(Boolean) ? 'different' : 'not on record for both'
    log(`Alt check: first device ${result(devices)}, first IP ${result(ips)}`)
  }

  if (await getPriorPayment(pg, referrer.id, referred.id)) {
    throw new Refusal(
      'The referrer already has a REFERRAL payment for this user'
    )
  }
}

// What payReferralBonus will pay, worked out the same way, for the dry run.
// The apply step pays whatever payReferralBonus returns and prints that.
async function quoteBonus(pg: SupabaseDirectClient, referrer: User) {
  const entitlements = await getActiveSupporterEntitlements(pg, referrer.id)
  const tier = resolveEffectiveTier({
    entitlements,
    bonusEligibility: referrer.bonusEligibility,
  })
  const multiplier = getEffectiveBonusMultiplier(tier, 'referral')
  const amount = roundTierBonus(REFERRAL_AMOUNT * multiplier)
  return { tier, multiplier, amount }
}

// The write half of refer-user.ts handleReferral, without its 60-minute limit,
// with the same READ COMMITTED transaction and deadlock retry. It locks both
// accounts, reruns every check on the locked rows, claims the referral with
// the same conditional update, then pays from the bank.
async function linkAndPay(
  pg: SupabaseDirectClient,
  referrer: User,
  referred: User,
  contract: Contract | undefined,
  args: Args
) {
  const referralFields = removeUndefinedProps({
    referredByUserId: referrer.id,
    referredByContractId: contract?.id,
    // Settles the referral here so the legacy first-bet/verify halves never
    // pay it again (paysLegacyReferralHalves).
    referralPayoutAtSignup: true,
  })

  return await transactWithRetries(
    pg,
    3,
    async (tx) => {
      await tx.manyOrNone(
        `select id from users where id in ($1, $2) order by id for update`,
        [referrer.id, referred.id]
      )
      const lockedReferrer = await getUser(referrer.id, tx)
      const lockedReferred = await getUser(referred.id, tx)
      if (!lockedReferrer || !lockedReferred) {
        throw new Refusal('An account disappeared since the checks ran')
      }
      await checkEligibility(tx, lockedReferrer, lockedReferred, args, () => {
        // already printed
      })

      const claimed = await tx.oneOrNone(
        `update users set data = data || $2::jsonb
         where id = $1
           and data->>'referredByUserId' is null
           and data->>'referredByContractId' is null
         returning id`,
        [referred.id, JSON.stringify(referralFields)]
      )
      if (!claimed) {
        throw new Refusal('The new account got a referrer since the checks ran')
      }

      return await payReferralBonus(tx, {
        referrer: lockedReferrer,
        referredUserId: referred.id,
        referredContractId: contract?.id,
        bonusType: 'signup',
        baseAmount: REFERRAL_AMOUNT,
      })
    },
    { mode: 'default', isExpectedError: (e) => e instanceof Refusal }
  )
}

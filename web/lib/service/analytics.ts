import { ENV } from 'common/envs/constants'
import { db } from 'web/lib/supabase/db'
import { removeUndefinedProps } from 'common/util/object'
import { getIsNative } from '../native/is-native'
import { ShareEvent } from 'common/events'
import { api, completeQuest } from 'web/lib/api/api'
import { auth } from 'web/lib/firebase/users'
import { ensureDeviceToken } from 'web/lib/util/device-token'
import { getHomeEnrollment } from 'web/lib/util/home-enrollment'
import { getEventEnvironment } from 'web/lib/util/event-environment'
import { QuestType } from 'common/quest'
import { run, SupabaseClient } from 'common/supabase/utils'
import { Json } from 'common/supabase/schema'
import {
  getStatSurface,
  STAT_SURFACE_EVENT_KEY,
  SURFACE_TRADE_EVENT,
  SURFACE_TRADE_SOURCE_EVENTS,
} from 'common/stat-surfaces'

type EventIds = {
  contractId?: string | null
  commentId?: string | null
  adId?: string | null
}

type EventData = Record<string, Json | undefined>

// Resolves true once the event is stored and false if storing it failed.
// Nothing here retries; a caller that must not lose an event can.
export async function track(name: string, properties?: EventIds & EventData) {
  const userId = auth.currentUser?.uid
  const deviceId = ensureDeviceToken()
  const isNative = getIsNative()
  // The /stats page funnel (Sports, Midterms, Perps) the event happened on.
  const funnel =
    typeof window === 'undefined'
      ? undefined
      : getStatSurface(window.location.pathname)

  // mqp: did you know typescript can't type `const x = { a: b, ...c }` correctly?
  // see https://github.com/microsoft/TypeScript/issues/27273
  const allProperties = Object.assign(
    properties ?? {},
    { isNative, deviceId },
    funnel ? { [STAT_SURFACE_EVENT_KEY]: funnel } : {}
  )

  // Both arms can see Browse on /. Home grid links already log a Home click.
  const enrollment = getHomeEnrollment()
  if (
    enrollment &&
    !userId &&
    typeof window !== 'undefined' &&
    window.location.pathname === '/' &&
    (name === 'bet intent' ||
      (name === 'click browse contract' && properties?.section !== 'home grid'))
  ) {
    Object.assign(allProperties, {
      browserId: enrollment.browserId,
      environment: getEventEnvironment(),
      path: '/',
    })
  }

  const { contractId, adId, commentId, ...data } = allProperties
  let stored = false
  try {
    if (ENV !== 'PROD') {
      console.log(name, userId, allProperties)
    }
    await insertUserEvent(name, data, db, userId, contractId, commentId, adId)
    stored = true
  } catch (e) {
    console.log('error tracking event:', e)
  }

  // Bets become contract interactions rather than user_events rows, so a
  // trade placed on a funnel page also gets a row of its own for the funnels.
  if (funnel && userId && SURFACE_TRADE_SOURCE_EVENTS.includes(name)) {
    try {
      await insertUserEvent(
        SURFACE_TRADE_EVENT,
        removeUndefinedProps({
          [STAT_SURFACE_EVENT_KEY]: funnel,
          kind: name,
          location: data.location,
          token: data.token,
          isNative,
          deviceId,
        }),
        db,
        userId,
        contractId
      )
    } catch (e) {
      console.log('error tracking event:', e)
    }
  }
  return stored
}

// Convenience functions:

export const trackCallback =
  (eventName: string, eventProperties?: any) => () => {
    track(eventName, eventProperties)
  }

export const withTracking =
  (
    f: (() => void) | (() => Promise<void>),
    eventName: string,
    eventProperties?: any
  ) =>
  async () => {
    const promise = f()
    track(eventName, eventProperties)
    await promise
  }

export async function trackShareEvent(
  eventName: string,
  url: string,
  eventProperties?: any
) {
  const shareEventData: Omit<ShareEvent, 'timestamp' | 'name'> = {
    url,
    type: 'copy sharing link',
  }
  await track(eventName, {
    ...shareEventData,
    ...eventProperties,
  })
  completeQuest({ questType: 'SHARES' as QuestType }).catch(() => {})
}

function insertUserEvent(
  name: string,
  data: EventData,
  db: SupabaseClient,
  userId?: string | null,
  contractId?: string | null,
  commentId?: string | null,
  adId?: string | null
) {
  if ((name === 'view market' || name === 'view market card') && contractId) {
    const kind = !!data?.isPromoted
      ? 'promoted'
      : name === 'view market'
      ? 'page'
      : 'card'
    if (userId == null) {
      return api('record-contract-view', { contractId, kind })
    } else {
      return api('record-contract-view', { userId, contractId, kind })
    }
  } else if (
    (name === 'click market card feed' ||
      name === 'click browse contract' ||
      name === 'bet' ||
      name === 'copy market link' ||
      name === 'comment' ||
      name === 'repost' ||
      name === 'like') &&
    contractId
  ) {
    const feedReason = data?.feedReason as string
    const isCardClick = name.includes('click market card')
    const kind =
      name === 'click browse contract'
        ? 'browse click'
        : name === 'copy market link'
        ? 'page share'
        : name === 'like' && feedReason
        ? 'card like'
        : name === 'like'
        ? 'page like'
        : name === 'comment'
        ? 'page comment'
        : name === 'repost'
        ? 'page repost'
        : !!data?.isPromoted && isCardClick
        ? 'promoted click'
        : isCardClick
        ? 'card click'
        : data?.location === 'feed card' ||
          data?.location === 'feed' ||
          !!feedReason
        ? 'card bet'
        : 'page bet'
    if (userId != null) {
      return api(
        'record-contract-interaction',
        removeUndefinedProps({
          contractId,
          commentId: commentId ?? undefined,
          kind: kind as any,
          feedType: feedReason,
          betGroupId: data?.betGroupId as string,
          betId: data?.betId as string,
        })
      )
    }
  } else if (name === 'view good comment' && contractId && commentId) {
    return api('record-comment-view', {
      contractId,
      commentId,
    })
  }
  return run(
    db.from('user_events').insert({
      name,
      data: removeUndefinedProps(data) as Record<string, Json>,
      user_id: userId,
      contract_id: contractId,
      comment_id: commentId,
      ad_id: adId,
    })
  )
}

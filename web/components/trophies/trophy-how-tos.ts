import {
  STARTER_MIN_TRADE_AMOUNT,
  STARTER_QUESTION_MIN_TRADERS,
} from 'common/trophies'
import { formatMoney } from 'common/util/format'

// Step-by-step explainers for the confusing starter trophies, keyed by trophy
// id, shown in the trophy info modal. Each step is a real screenshot of the
// site (phone width, device scale 2) with a tap ring over the control to press.
//
// To update a screenshot, capture the dev site at 390px CSS width, crop a
// 390 x 480 window and save it as WebP under web/public/trophies/how-to/.
// Tap positions are percentages of the image width and height.

export type HowToStep = {
  caption: string
  image: string
  tap: { x: number; y: number }
}

export type TrophyHowToContent = {
  title: string
  steps: HowToStep[]
  // A button to go do it. Leave it out when the trophy has its own link
  // (definition.link): the info modal already shows that one.
  action?: { label: string; href: string }
}

export const HOW_TO_IMAGE_WIDTH = 780
export const HOW_TO_IMAGE_HEIGHT = 960

const img = (name: string) => `/trophies/how-to/${name}.webp`
const MIN_TRADE = formatMoney(STARTER_MIN_TRADE_AMOUNT)
const findMarket = { label: 'Find a market', href: '/home' }

const TROPHY_HOW_TOS: Record<string, TrophyHowToContent> = {
  'starter-trades': {
    title: 'How to make a trade',
    steps: [
      {
        caption: 'Open a market and press Bet YES or Bet NO.',
        image: img('trade-1'),
        tap: { x: 26.4, y: 85.4 },
      },
      {
        caption: `Enter an amount, ${MIN_TRADE} or more.`,
        image: img('trade-2'),
        tap: { x: 28.2, y: 46.3 },
      },
      {
        caption: 'Press Buy to place your bet.',
        image: img('trade-2'),
        tap: { x: 50, y: 81.3 },
      },
    ],
    action: findMarket,
  },
  'starter-sells': {
    title: 'How to sell a position',
    steps: [
      {
        caption: "Open a market you've bet on and find your position.",
        image: img('sell-1'),
        tap: { x: 16.7, y: 62.1 },
      },
      {
        caption: 'Press Sell.',
        image: img('sell-1'),
        tap: { x: 9.5, y: 73.5 },
      },
      {
        caption: `Pick how many shares, then press Sell. ${MIN_TRADE} or more counts.`,
        image: img('sell-2'),
        tap: { x: 50, y: 91.3 },
      },
    ],
    action: findMarket,
  },
  'starter-limit-orders': {
    title: 'How to place a limit order',
    steps: [
      {
        caption: 'Press Bet YES or Bet NO, then switch from Quick to Limit.',
        image: img('limit-1'),
        tap: { x: 73.6, y: 14.2 },
      },
      {
        caption: 'Set the probability you want, and an amount.',
        image: img('limit-2'),
        tap: { x: 28.2, y: 56.3 },
      },
      {
        caption: 'Press Buy to place your order.',
        image: img('limit-2'),
        tap: { x: 50, y: 92.1 },
      },
      {
        caption: 'Your order fills when the market reaches that probability.',
        image: img('limit-3'),
        tap: { x: 36.7, y: 76.3 },
      },
    ],
    action: findMarket,
  },
  'starter-membership': {
    title: 'How to become a member',
    steps: [
      {
        caption: 'Pick Plus, Pro or Premium.',
        image: img('member-1'),
        tap: { x: 50, y: 34.8 },
      },
      {
        caption: 'Press the button under the plans.',
        image: img('member-1'),
        tap: { x: 50, y: 54.4 },
      },
      {
        caption: "Press Purchase. It's paid in mana.",
        image: img('member-2'),
        tap: { x: 82.3, y: 91.3 },
      },
    ],
  },
  'starter-questions': {
    title: 'How to ask a question',
    steps: [
      {
        caption: 'Type your question.',
        image: img('create-1'),
        tap: { x: 50, y: 67.3 },
      },
      {
        caption: 'Press Create.',
        image: img('create-2'),
        tap: { x: 50, y: 95 },
      },
      {
        caption: `Press Link to copy it, then share it. It counts once ${STARTER_QUESTION_MIN_TRADERS} people bet on it.`,
        image: img('create-3'),
        tap: { x: 40, y: 84.2 },
      },
    ],
  },
  'starter-referrals': {
    title: 'How to invite a friend',
    steps: [
      {
        caption: 'Copy your invite link.',
        image: img('ref-1'),
        tap: { x: 84.6, y: 88.8 },
      },
      {
        caption: 'Send it to a friend. It counts once they sign up with it.',
        image: img('ref-2'),
        tap: { x: 12.6, y: 36.9 },
      },
    ],
  },
}

export function getTrophyHowTo(
  trophyId: string
): TrophyHowToContent | undefined {
  return TROPHY_HOW_TOS[trophyId]
}

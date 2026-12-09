import clsx from 'clsx'
import { sortBy, uniq } from 'lodash'
import { ReactNode } from 'react'

import {
  BDL_DEFAULT_MAX_LEAD_DAYS,
  BDL_DEFAULT_STARTING_LIQUIDITY,
  BDL_KEY_REQUESTS_PER_MINUTE,
} from 'common/bdl/constants'
import { AUTOMATION_WAVES } from 'common/bdl/league-automation'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import { MAJOR_LEAGUES, MAX_SPORTS_BASE_ANTE } from 'common/bdl/major-leagues'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import {
  ANTE_RESERVE,
  DEFAULT_KICKOFF_ADD_ANTE,
  MIN_BOOKS,
  MIN_WITHDRAWAL,
  WITHDRAW_LEAD_MS,
} from 'common/sports-kickoff-liquidity'
import {
  BDL_AUTO_LIVE_INTERVAL,
  DEFAULT_FINALS_INTERVAL,
} from 'common/sports-score-polling'
import { waveLeagues } from './admin-league-automation'

// One collapsed "How this works" per Sports Admin tab. Tooltips stay one
// line; the detail lives here.
export function AdminHowItWorks(props: {
  provider: 'bdl' | 'other'
  className?: string
}) {
  const { provider, className } = props
  return (
    <details
      className={clsx(
        'border-ink-200 bg-canvas-50 rounded-lg border text-sm',
        className
      )}
    >
      <summary className="text-ink-800 cursor-pointer select-none px-4 py-3 font-semibold">
        How this works
      </summary>
      <div className="border-ink-200 text-ink-700 space-y-4 border-t px-4 py-3">
        {provider === 'bdl' ? <BdlExplainer /> : <OtherProvidersExplainer />}
      </div>
    </details>
  )
}

const mana = (n: number) => 'Ṁ' + n.toLocaleString('en-US')
const minutes = (ms: number) => ms / 60_000
const WAVES = sortBy(uniq(Object.values(AUTOMATION_WAVES)))
// The ante and amount the worked examples use.
const EXAMPLE_ANTE = 2000
const EXAMPLE_LEFT = 1000

function Topic(props: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="text-ink-900 font-semibold">{props.title}</h3>
      {props.children}
    </section>
  )
}

function Bullets(props: { children: ReactNode }) {
  return <ul className="ml-4 list-disc space-y-1">{props.children}</ul>
}

function BdlExplainer() {
  const labels = MAJOR_LEAGUES.map((key) => BDL_LEAGUES[key].label)
  const majors =
    labels.slice(0, -1).join(', ') + ' and ' + labels[labels.length - 1]
  const ante = BDL_DEFAULT_STARTING_LIQUIDITY
  return (
    <>
      <Topic title="Switching a league on">
        <Bullets>
          <li>
            Every league starts off. Switching one on first shows a preview of
            what it would create; nothing is created until you confirm.
          </li>
          <li>
            Once on, the scheduler creates every eligible game starting in the
            next {BDL_DEFAULT_MAX_LEAD_DAYS} days, at :11 past each hour
            (esports at :15). @ManifoldSports funds each market with the
            league&apos;s ante: {mana(ante)} by default,{' '}
            {mana(MAX_SPORTS_BASE_ANTE)} at most.
          </li>
          <li>
            Switching a league off stops its automatic creation only. Open
            markets keep settling and get corrections for 72 hours after they
            resolve.
          </li>
          <li>A league marked Status only has no automatic creation yet.</li>
        </Bullets>
      </Topic>

      <Topic title="Preview and manual creation">
        <Bullets>
          <li>
            <strong>Preview</strong> shows what the next hourly run would
            create. It works while the league is off and creates nothing.
          </li>
          <li>
            <strong>Create now</strong> runs the league&apos;s hourly creation
            immediately. The league must be on.
          </li>
          <li>
            <strong>Create selected</strong> creates just the ticked games, even
            while the league is off, at no more than the ante the preview
            showed. A game marked &quot;Held by a cap&quot; can be ticked in
            place of another.
          </li>
          <li>
            Both go through the same checks as the hourly run: ante, caps and
            duplicates.
          </li>
        </Bullets>
      </Topic>

      <Topic title="Caps">
        <p>
          Each cap defaults to No cap. Only a market&apos;s opening ante counts.
          A game that would go over a cap is skipped; a later run creates it
          once the cap has room, if the game hasn&apos;t started.
        </p>
        <Bullets>
          <li>
            <strong>League daily cap</strong>: the most one league can spend on
            antes per UTC day.
          </li>
          <li>
            <strong>Wave cap</strong>: a wave is a group of leagues that share
            one budget. The wave cap is the most all of its leagues together can
            spend on antes per UTC month.
            <ul className="ml-4 mt-1 list-[circle] space-y-0.5">
              {WAVES.map((wave) => (
                <li key={wave}>
                  Wave {wave}:{' '}
                  {waveLeagues(wave)
                    .map((key) => BDL_LEAGUES[key].label)
                    .join(', ')}
                </li>
              ))}
            </ul>
          </li>
          <li>
            <strong>Global open cap</strong>: the most ante that can sit in
            unresolved sports markets at once, across every league and provider.
            A market stops counting when it resolves.
          </li>
        </Bullets>
        <p>
          Example: a wave 2 cap of {mana(30_000)} with a {mana(ante)} ante
          allows {(30_000 / ante).toLocaleString('en-US')} new markets a month
          across all wave 2 leagues.
        </p>
      </Topic>

      <Topic title="Left at kickoff (Ṁ)">
        <Bullets>
          <li>
            {minutes(WITHDRAW_LEAD_MS)} minutes before a game starts, the job
            first returns all pending (not yet pooled) liquidity to whoever
            added it. It then shrinks the pools at unchanged prices until the
            market&apos;s worst-case payout is the amount set.
          </li>
          <li>
            Everyone with liquidity, house and users, gets their share back by
            LP shares.
          </li>
          <li>Blank is off. 0 takes as much as the pools allow.</li>
          <li>
            A withdrawal under {mana(MIN_WITHDRAWAL)} is skipped, so on a{' '}
            {mana(ante)}-ante market nobody added liquidity to, any amount above{' '}
            {mana(ante - MIN_WITHDRAWAL)} withdraws nothing.
          </li>
          <li>
            Example: ante {mana(EXAMPLE_ANTE)}, Left at kickoff{' '}
            {mana(EXAMPLE_LEFT)}. On an untraded 50/50 market,{' '}
            {mana(EXAMPLE_ANTE - EXAMPLE_LEFT)} comes back to the house at
            kickoff; a lopsided or traded market returns less.
          </li>
          <li>
            On prod no mana moves until both liquidity code switches (LP units
            and pool withdrawal) are on; until then withdrawals are held.
            Kickoff liquidity under Other providers lists each withdrawal and
            shows the switches; a global mode set there also applies here.
          </li>
        </Bullets>
      </Topic>

      <Topic title="Live scores and requests">
        <Bullets>
          <li>
            Auto reads live scores every {BDL_AUTO_LIVE_INTERVAL} s while one of
            the league&apos;s games is live. Only team-game leagues read live
            scores; tennis, golf, MMA and esports check results on their own
            schedule.
          </li>
          <li>
            Finals checks keep resolving games even with live scores off. Their
            interval is set under Other providers (
            {DEFAULT_FINALS_INTERVAL / 60} min by default).
          </li>
          <li>
            The BALLDONTLIE key allows{' '}
            {BDL_KEY_REQUESTS_PER_MINUTE.toLocaleString('en-US')} requests a
            minute, with no daily cap. For {majors} games, one live poll reads
            the league&apos;s whole game day at once; college and soccer games
            are read one game at a time.
          </li>
        </Bullets>
      </Topic>
    </>
  )
}

function OtherProvidersExplainer() {
  const bdl = isSportsBdlEnabled()
  return (
    <>
      <Topic title="Creating games">
        <Bullets>
          <li>
            The Odds API job creates the next two weeks&apos; games at 6:07 AM
            and 12:07 PM LA for every phase switched on, up to 25 per
            competition per run, at {mana(1000)} each, funded by
            @ManifoldSports. F1 sessions come from BALLDONTLIE daily at 6:30 AM
            LA.
          </li>
          <li>
            Switching a phase off stops new games only; markets already created
            still follow the kickoff and resolve.
          </li>
          {bdl && (
            <li>
              A competition runs on one provider at a time. An Odds API phase
              can&apos;t be switched on while the same league is on under
              BALLDONTLIE for overlapping dates. To move a league, switch its
              Odds phase off here, then switch the league on under BALLDONTLIE.
            </li>
          )}
          <li>
            Pick one sport and competition to preview (dry run) or create games
            by hand. The football-data competitions (World Cup 2026, Champions
            League 2026, Premier League 2025/26) run their own pipeline.
          </li>
        </Bullets>
      </Topic>

      <Topic title="Kickoff liquidity">
        <Bullets>
          <li>
            {minutes(WITHDRAW_LEAD_MS)} minutes before kickoff, a game with
            auto-withdraw on is withdrawn down to its Left at kickoff amount:
            pending liquidity goes back to whoever added it, then the pools
            shrink at unchanged prices and everyone is paid by LP shares. A
            withdrawal under {mana(MIN_WITHDRAWAL)} is skipped.
          </li>
          <li>
            Auto-add: in live mode, a game quoted by {MIN_BOOKS} or more
            bookmakers opens at the competition&apos;s ante (
            {mana(DEFAULT_KICKOFF_ADD_ANTE)} by default) instead of {mana(1000)}
            , if @ManifoldSports keeps {mana(ANTE_RESERVE)} after paying it.
          </li>
          <li>
            Modes: off does nothing; dry run records what it would do and moves
            no mana; drain runs withdrawals but adds no antes; live does both.
          </li>
          <li>
            A game runs at the lowest of its global, competition and game modes,
            and a missing global or competition row counts as off. A live window
            limits live to kickoffs inside it; the rest run as dry run.
          </li>
          {bdl && (
            <li>
              BALLDONTLIE games use their league&apos;s Left at kickoff (Ṁ) in
              League automation instead of a competition row; a global or game
              mode set here still limits them.
            </li>
          )}
          <li>
            Example: opening ante {mana(EXAMPLE_ANTE)}, Left at kickoff{' '}
            {mana(EXAMPLE_LEFT)}. On an untraded 50/50 market,{' '}
            {mana(EXAMPLE_ANTE - EXAMPLE_LEFT)} comes back to the house at
            kickoff; a lopsided or traded market returns less.
          </li>
          <li>
            No mana moves until both code switches (LP units and pool
            withdrawal) are on in the build. The panel shows both, and the
            scheduler&apos;s last run.
          </li>
        </Bullets>
      </Topic>

      <Topic title="Live scores and credits">
        <Bullets>
          <li>
            While a sport&apos;s games are on, the resolver asks The Odds API
            for scores at its live interval and resolves each game from the
            final.
          </li>
          <li>
            One call covers every game of a league, so the cost is per league
            per hour of play: every 2 min is about 30 credits an hour. A finals
            check costs 2 credits.
          </li>
          <li>
            Finals checks run from when a game is due to end, so games resolve
            even with live scores off.
          </li>
          <li>
            Adaptive polling sets sports left at default to 2 min for one game,
            1 min for 2–3 and 30 s for 4 or more.
          </li>
        </Bullets>
      </Topic>
    </>
  )
}

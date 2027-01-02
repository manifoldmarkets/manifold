import Router from 'next/router'

import { SEO } from 'web/components/SEO'
import { DailyStats } from 'web/components/home/daily-stats'
import { Page } from 'web/components/layout/page'
import { DowntimeBanner, HolidaySaleBanner } from 'web/components/nav/banner'
import { Welcome } from 'web/components/onboarding/welcome'
import { VerificationResultModal } from 'web/components/onboarding/verification-result-modal'
import { FlaggedAccountBanner } from 'web/components/user/flagged-account-banner'
import { WrappedBanner } from 'web/components/wrapped/wrapped-banner'
import { useRedirectIfSignedOut } from 'web/hooks/use-redirect-if-signed-out'
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useUser } from 'web/hooks/use-user'
import { track } from 'web/lib/service/analytics'
import { BrowsePageContent, BrowseViewToggle } from '../browse'
import { useBrowseView } from 'web/components/browse-v2/use-browse-view'
import { ManaCoin } from 'web/public/custom-components/manaCoin'
export default function Home() {
  const user = useUser()
  useSaveReferral(user)
  useRedirectIfSignedOut()
  const browseView = useBrowseView({ enabled: !!user })

  return (
    <Page trackPageView={'home'} className="min-w-0 lg:px-4">
      <Welcome />
      <VerificationResultModal />
      <SEO title={`Home`} description={`Browse all questions`} url={`/home`} />
      <HolidaySaleBanner />
      <DowntimeBanner />
      {/* Renders only for admin-flagged accounts, which earn zero bonuses
          until they verify. Nobody else is prompted to verify here. */}
      <FlaggedAccountBanner user={user} />
      {user && <WrappedBanner key={user.id} userId={user.id} />}
      <DailyStats className="w-full px-3 pb-1 pt-2 lg:px-0" user={user}>
        <BrowseViewToggle browseView={browseView} />
      </DailyStats>
      <BrowsePageContent browseView={browseView} hideViewSwitch />
      {user && (
        <button
          type="button"
          className="focus:ring-primary-500 from-primary-500 fixed bottom-[64px] right-3 z-20 inline-flex items-center gap-2 rounded-full bg-gradient-to-r to-fuchsia-500 px-4 py-3 text-white shadow-sm hover:brightness-110 focus:outline-none focus:ring-2 focus:ring-offset-2 lg:hidden"
          onClick={() => {
            Router.push('/checkout')
            track('mobile buy mana button')
          }}
        >
          <span className="font-semibold">Get mana</span>
          <ManaCoin className="h-5 w-5" />
        </button>
      )}
      {/* Preload feed */}
      {/* {user && <LiveGeneratedFeed userId={user.id} hidden />} */}
      {/* {user && <ExploreContent render={false} />} */}
    </Page>
  )
}

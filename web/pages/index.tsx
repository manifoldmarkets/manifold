import { GetServerSidePropsContext } from 'next'
import dynamic from 'next/dynamic'

import { HomeSkeleton } from 'web/components/home-landing/home-skeleton'
import { useHomeLanding } from 'web/hooks/use-home-landing'
import { redirectIfLoggedIn } from 'web/lib/firebase/server-auth'
import BrowsePage from './browse'

const HomeLanding = dynamic(
  () =>
    import('web/components/home-landing/home-landing').then(
      (m) => m.HomeLanding
    ),
  { loading: HomeSkeleton }
)

const redirectToHome = redirectIfLoggedIn('/home')
export const getServerSideProps = async (ctx: GetServerSidePropsContext) =>
  ctx.query.home === 'preview' ? { props: {} } : redirectToHome(ctx)

export default function Index() {
  const assignment = useHomeLanding()
  if (!assignment) return <HomeSkeleton />
  if (!assignment.showHome) return <BrowsePage />
  return (
    <HomeLanding
      trackEvents={!!assignment.enrollment}
      fallback={<BrowsePage />}
    />
  )
}

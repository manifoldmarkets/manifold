import { canPreview } from 'web/components/new-discovery/preview-access'
import type { GetServerSideProps } from 'next'
import Head from 'next/head'
import { Page } from 'web/components/layout/page'
import { BrowsePageContent } from '../../browse'

// Fixed signed-out render for visual comparison. Do not mount the
// rollout hook or make the account and order controls interactive.
export const getServerSideProps: GetServerSideProps = async () => {
  if (!canPreview()) return { notFound: true }
  return { props: { auth: null } }
}
export default function Reference() {
  return (
    <div ref={(element) => element?.setAttribute('inert', '')}>
      <Head>
        <title>Signed-out reference · Manifold</title>
        <meta name="robots" content="noindex,nofollow" />
      </Head>
      <Page trackPageView={false} hideGoogleOneTap className="min-w-0 lg:px-4">
        <BrowsePageContent
          browseView={{
            ready: true,
            view: 'new',
            setView: () => {},
            cohort: undefined,
            variant: undefined,
            choiceSource: 'default',
          }}
        />
      </Page>
    </div>
  )
}

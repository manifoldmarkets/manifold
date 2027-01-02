import { ContractParams, MaybeAuthedContractParams } from 'common/contract'
import { getContractParams } from 'common/contract-params'
import { base64toPoints } from 'common/edge/og'
import { getContractFromSlug } from 'common/supabase/contracts'
import { removeUndefinedProps } from 'common/util/object'
import { ContractPageContent } from 'web/components/contract/contract-page'
import { ContractSEO } from 'web/components/contract/contract-seo'
import { Page } from 'web/components/layout/page'
import { Title } from 'web/components/widgets/title'
import { useIsIframe } from 'web/hooks/use-is-iframe'
import { initSupabaseAdmin } from 'web/lib/supabase/admin-db'
import Custom404 from '../404'
import ContractEmbedPage from '../embed/[username]/[contractSlug]'

// How soon a page that was built without its chart or a count is built again.
const MISSING_PARTS_REVALIDATE_SECONDS = 5 * 60

export async function getStaticProps(ctx: {
  params: { username: string; contractSlug: string }
  revalidateReason?: 'on-demand' | 'build' | 'stale'
}) {
  const { contractSlug } = ctx.params
  const adminDb = await initSupabaseAdmin()

  let contract
  try {
    contract = await getContractFromSlug(adminDb, contractSlug)
  } catch (error) {
    console.error('DB error fetching contract:', contractSlug, error)
    // Throw so ISR serves the previous static page and retries later.
    throw error
  }

  if (!contract) {
    return { notFound: true }
  }

  if (contract.deleted) {
    return {
      props: {
        state: 'deleted',
        slug: contract.slug,
        visibility: contract.visibility,
      },
    }
  }

  let props
  try {
    props = await getContractParams(contract, adminDb, {
      // On-demand rebuilds replace a page that is already up: if a part can't be
      // read, throw and keep that page. Otherwise a visitor may be waiting with
      // no page to fall back on, and one without its chart beats an error.
      allowMissingParts: ctx.revalidateReason !== 'on-demand',
    })
  } catch (error) {
    console.error('DB error fetching contract params:', contractSlug, error)
    // Throw so ISR serves the previous static page and retries later.
    throw error
  }

  return {
    props: {
      state: 'authed',
      params: removeUndefinedProps(props),
    },
    ...(props.isMissingParts && {
      revalidate: MISSING_PARTS_REVALIDATE_SECONDS,
    }),
  }
}

export async function getStaticPaths() {
  return { paths: [], fallback: 'blocking' }
}

export default function ContractPage(props: MaybeAuthedContractParams) {
  if (props.state === 'deleted') {
    return (
      <Page trackPageView={false}>
        <div className="flex h-[50vh] flex-col items-center justify-center">
          <Title>Question deleted</Title>
        </div>
      </Page>
    )
  }

  return <NonPrivateContractPage contractParams={props.params} />
}

function NonPrivateContractPage(props: { contractParams: ContractParams }) {
  const { contract, pointsString, isMissingPoints, ogCardProps } =
    props.contractParams

  const points = isMissingPoints
    ? null
    : pointsString
    ? base64toPoints(pointsString)
    : []

  const inIframe = useIsIframe()
  if (!contract) {
    return <Custom404 customText="Unable to fetch question" />
  }
  if (inIframe) {
    return <ContractEmbedPage contract={contract} points={points} />
  }

  return (
    <Page trackPageView={false} className="xl:col-span-10">
      <ContractSEO contract={contract} ogCardProps={ogCardProps} />
      <ContractPageContent key={contract.id} {...props.contractParams} />
    </Page>
  )
}

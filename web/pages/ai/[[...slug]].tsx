import { AiHubData } from 'common/ai-hub'
import { unauthedApi } from 'common/util/api'
import { AiHub } from 'web/components/ai-hub/ai-hub'
import { Page } from 'web/components/layout/page'
import { SEO } from 'web/components/SEO'

export async function getStaticPaths() {
  return { paths: [], fallback: 'blocking' }
}

export async function getStaticProps(ctx: { params?: { slug?: string[] } }) {
  // Older links to tabs of the previous AI page (/ai/...) go to the one page,
  // so that each of them is not built and cached as its own copy.
  if ((ctx.params?.slug?.length ?? 0) > 0) {
    return { redirect: { destination: '/ai', permanent: false } }
  }

  let data: AiHubData | null = null
  try {
    data = await unauthedApi('get-ai-hub', {})
  } catch (error) {
    // The page still renders, and the browser asks the API itself.
    console.error(
      'get-ai-hub failed in getStaticProps:',
      error instanceof Error ? error.message : String(error)
    )
  }
  return { props: { data }, revalidate: 60 }
}

export default function AiPage(props: { data: AiHubData | null }) {
  return (
    <Page trackPageView="ai dashboard" className="min-w-0 lg:col-span-10">
      <SEO
        title="AI"
        description="What AI has done and the odds on what it does next: a to-do list you can wind back to 2023, live odds on today’s AI news, and AGI timelines."
        url="/ai"
        image="/ai.png"
      />
      <AiHub initial={props.data} />
    </Page>
  )
}

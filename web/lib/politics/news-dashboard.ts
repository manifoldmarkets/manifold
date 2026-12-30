import { Contract } from 'common/contract'
import { DashboardLinkItem, DashboardQuestionItem } from 'common/dashboard'
import { getContracts } from 'common/supabase/contracts'
import { filterDefined } from 'common/util/array'
import { removeUndefinedProps } from 'common/util/object'
import { capitalize, keyBy, omit } from 'lodash'
import { DashboardEndpoints } from 'web/components/dashboard/dashboard-page'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import { NewsDashboardPageProps } from 'web/public/data/elections-data'

// Anyone can put any link on a dashboard, so don't read the page here: the API
// only connects to public addresses.
export const getLinkPreviews = async (urls: string[]) => {
  const previews = await Promise.all(
    // The browser loads the rest.
    urls.slice(0, 20).map((url) =>
      api('fetch-link-preview', { url }).catch((e) => {
        console.error('No preview for', url, e)
        return undefined
      })
    )
  )
  return keyBy(filterDefined(previews), 'url')
}

export const getDashboardProps = async (
  slug: string,
  endpointProps?: { slug: DashboardEndpoints; topSlug: string }
): Promise<NewsDashboardPageProps> => {
  const dashboard = await api('get-dashboard-from-slug', {
    dashboardSlug: slug,
  })

  const links = dashboard.items
    .filter((item): item is DashboardLinkItem => item.type === 'link')
    .map((item) => item.url)

  const questionSlugs = dashboard.items
    .filter((item): item is DashboardQuestionItem => item.type === 'question')
    .map((item) => item.slug)
    .slice(0, 20) // preload just the first n questions

  const previews = await getLinkPreviews(links)
  const fullContracts = await getContracts(db, questionSlugs, 'slug')
  const contracts = fullContracts.map((c) =>
    // remove some heavy fields that are not needed for the cards
    removeUndefinedProps(omit(c, 'description', 'coverImageUrl'))
  )

  const headlines = await api(
    'headlines',
    removeUndefinedProps({ slug: endpointProps?.slug })
  )
  if (endpointProps?.topSlug) {
    const topSlug = endpointProps.topSlug
    headlines.unshift({
      id: topSlug,
      slug: '',
      title: capitalize(topSlug),
    })
  }
  return {
    state: 'success',
    initialDashboard: dashboard,
    headlines,
    previews,
    // Heavy fields (description, coverImageUrl) are stripped above for the
    // cards; the cast keeps the public type as Contract[].
    initialContracts: contracts as Contract[],
    slug,
  }
}

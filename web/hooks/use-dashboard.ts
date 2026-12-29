import { useEffect, useState } from 'react'
import { useIsAuthorized } from './use-user'
import { Dashboard } from 'common/dashboard'
import { api, getYourDashboards } from 'web/lib/api/api'
import { getYourFollowedDashboards } from 'web/lib/api/api'

export function useDashboardFromSlug(slug: string) {
  const [dashboard, setDashboard] = useState<Dashboard>()

  useEffect(() => {
    let stale = false
    api('get-dashboard-from-slug', { dashboardSlug: slug }).then((result) => {
      // An answer for the last slug can come after the one for this slug
      if (!stale) setDashboard(result as Dashboard)
    })
    return () => {
      stale = true
    }
  }, [slug])

  return dashboard
}

export function useYourDashboards() {
  const isAuth = useIsAuthorized()

  const [yourDashboards, setYourDashboards] = useState<Dashboard[] | undefined>(
    undefined
  )

  useEffect(() => {
    if (!isAuth) return
    getYourDashboards().then((results) => {
      setYourDashboards(results.dashboards as Dashboard[])
    })
  }, [isAuth])

  return yourDashboards
}

export function useYourFollowedDashboards() {
  const isAuth = useIsAuthorized()

  const [followedDashboards, setFollowedDashboards] = useState<
    Dashboard[] | undefined
  >(undefined)

  useEffect(() => {
    if (!isAuth) return
    getYourFollowedDashboards().then((results) => {
      setFollowedDashboards(results.dashboards as Dashboard[])
    })
  }, [isAuth])

  return followedDashboards
}

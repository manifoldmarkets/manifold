import { removeNullOrUndefinedProps } from 'common/util/object'
import { useEffect, useRef } from 'react'
import { track } from 'web/lib/service/analytics'
import { useIsAuthorized } from './use-user'

export const useSaveCampaign = () => {
  const isAuthed = useIsAuthorized()
  const tracked = useRef(false)
  useEffect(() => {
    // Wait for sign-in to load, so the visit is logged under the right person.
    if (isAuthed === undefined || tracked.current) return
    const urlParams = new URLSearchParams(window.location.search)
    const campaign = urlParams.get('c')
    if (!campaign) return
    tracked.current = true

    const creative = urlParams.get('cr')

    track('view campaign', removeNullOrUndefinedProps({ campaign, creative }))
  }, [isAuthed])
}

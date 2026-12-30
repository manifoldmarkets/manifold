// Names an email link, so a visit from it can be counted. Pages that call
// useSaveCampaign (market pages, dashboards, elections) log a 'view campaign'
// event with these two names.
export const EMAIL_CAMPAIGN_PARAM = 'c'
export const EMAIL_VERSION_PARAM = 'cr'

export const withEmailCampaign = (
  url: string,
  campaign: string,
  version: string
) => {
  const named = new URL(url)
  named.searchParams.set(EMAIL_CAMPAIGN_PARAM, campaign)
  named.searchParams.set(EMAIL_VERSION_PARAM, version)
  return named.toString()
}

// The Monday email of markets picked for each person.
export const TRENDING_EMAIL_CAMPAIGN = 'email-trending'
// The version everyone gets when no test is running.
export const CURRENT_EMAIL_VERSION = 'current'

/**
 * What links and Mailgun call a version. During a test it includes the test's
 * name, so clicks on last week's email don't count towards this week's test.
 */
export const getEmailVersionLabel = (version: string, test?: string) =>
  test ? `${test}-${version}` : version

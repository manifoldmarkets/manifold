import { Contract } from 'common/contract'

// Versions of the weekly trending email that live in the code, so each can be
// reviewed and tested like any other change. The current email isn't here: it
// is the 'interesting-markets' template in Mailgun.
//
// To test a new one: add it here under its name, then add a test that names it
// to EMAIL_TESTS in common/src/email-tests.ts.

export type TrendingEmailVersion = {
  /** Someone with fewer markets to show than this gets no email. */
  minMarkets: number
  render: (
    /** Best first. */
    contracts: Contract[],
    /** Must be in the email. */
    unsubscribeUrl: string,
    /** Use this for every link to a market: visits are counted from it. */
    marketLink: (contract: Contract) => string
  ) => { subject: string; html: string; text: string }
}

export const TRENDING_EMAIL_VERSIONS: Readonly<
  Record<string, TrendingEmailVersion>
> = {}

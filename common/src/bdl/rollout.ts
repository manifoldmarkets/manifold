/**
 * The BALLDONTLIE sports code runs everywhere by default. League switches in
 * Sports Admin decide what it creates. Setting NEXT_PUBLIC_SPORTS_BDL_ENABLED
 * to 'false' on a process or a web build is an emergency off; deploys never set it.
 */
export const isSportsBdlEnabled = () =>
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED !== 'false'

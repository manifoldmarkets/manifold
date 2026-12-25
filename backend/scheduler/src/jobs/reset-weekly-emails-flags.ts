import { createSupabaseDirectClient } from 'shared/supabase/init'

export async function resetWeeklyEmailsFlags() {
  const pg = createSupabaseDirectClient()
  // Most rows are already reset; leave those alone.
  await pg.none(
    `update private_users
     set weekly_portfolio_email_sent = false, weekly_trending_email_sent = false
     where weekly_portfolio_email_sent is distinct from false
        or weekly_trending_email_sent is distinct from false`
  )
}

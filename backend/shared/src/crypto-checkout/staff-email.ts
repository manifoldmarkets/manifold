import { sendTextEmail } from 'shared/send-email'
import { isProd, log } from 'shared/utils'

const STAFF_EMAIL = 'tod@manifold.markets'

// For crypto money that only a person can sort out. The error log alone reaches
// nobody: prod's alert policies don't match these lines. Throws if the email
// was not accepted.
export const emailStaff = async (subject: string, text: string) => {
  if (!isProd()) {
    log.warn(`Staff email, only logged outside prod: ${subject}\n${text}`)
    return
  }
  const sent = await sendTextEmail(STAFF_EMAIL, subject, text)
  if (!sent) throw new Error(`Staff email not sent: ${subject}`)
}

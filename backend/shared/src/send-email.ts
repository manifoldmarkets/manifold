import * as mailgun from 'mailgun-js'
import { tryOrLogError } from 'shared/helpers/try-or-log-error'
import { getOneClickUnsubscribeHeaders } from './unsubscribe-links'
import { log } from './utils'

const initMailgun = () => {
  const apiKey = process.env.MAILGUN_KEY as string
  return mailgun({ apiKey, domain: 'mg.manifold.markets' })
}

// Who an email went to stays out of the logs: the id Mailgun gave it finds the
// recipient in Mailgun's own log.
export const sendTextEmail = async (
  to: string,
  subject: string,
  text: string,
  // Mailgun options, plus any extra "h:" headers (e.g. List-Unsubscribe).
  options?: Partial<mailgun.messages.SendData> & {
    [header: `h:${string}`]: string
  }
) => {
  const data: mailgun.messages.SendData = {
    'o:tracking-clicks': 'htmlonly',
    ...options,
    from: options?.from ?? 'Manifold <info@manifold.markets>',
    to,
    subject,
    text,
  }
  const mg = initMailgun().messages()
  const result = await tryOrLogError(mg.send(data))
  if (result != null) {
    log(`Sent text email with subject ${subject}`, { mailgunId: result.id })
  }
  return result
}

export const sendTemplateEmail = async (
  to: string,
  subject: string,
  templateId: string,
  templateData: Record<string, string>,
  options?: Partial<mailgun.messages.SendTemplateData>
) => {
  const data: mailgun.messages.SendTemplateData = {
    ...getOneClickUnsubscribeHeaders(templateData.unsubscribeUrl),
    ...options,
    from: options?.from ?? 'Manifold <info@manifold.markets>',
    to,
    subject,
    template: templateId,
    'h:X-Mailgun-Variables': JSON.stringify(templateData),
    'o:tag': templateId,
    'o:tracking': true,
  }
  // The subject can hold a user's name, so the log says which template.
  log(`Sending template email ${templateId}`)
  const mg = initMailgun().messages()
  const result = await tryOrLogError(mg.send(data))
  if (result != null) {
    log(`Sent template email ${templateId}`, { mailgunId: result.id })
  }
  return result
}

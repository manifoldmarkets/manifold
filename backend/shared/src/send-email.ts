import * as mailgun from 'mailgun-js'
import { tryOrLogError } from 'shared/helpers/try-or-log-error'
import { log } from './utils'

const initMailgun = () => {
  const apiKey = process.env.MAILGUN_KEY as string
  return mailgun({ apiKey, domain: 'mg.manifold.markets' })
}

// Mailgun reports on each tag separately, and allows an email several.
const withExtraTags = (tag: string, extraTags: string[]) =>
  extraTags.length > 0 ? [tag, ...extraTags] : tag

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
  options?: Partial<mailgun.messages.SendTemplateData>,
  extraTags: string[] = []
) => {
  const data: mailgun.messages.SendTemplateData = {
    ...options,
    from: options?.from ?? 'Manifold <info@manifold.markets>',
    to,
    subject,
    template: templateId,
    'h:X-Mailgun-Variables': JSON.stringify(templateData),
    'o:tag': withExtraTags(templateId, extraTags),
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

// For emails built in the code rather than from a Mailgun template.
export const sendHtmlEmail = async (
  to: string,
  // What Mailgun's reports call this email.
  tag: string,
  email: { subject: string; html: string; text: string },
  options?: Partial<mailgun.messages.SendData>,
  extraTags: string[] = []
) => {
  const data: mailgun.messages.SendData = {
    ...options,
    from: options?.from ?? 'Manifold <info@manifold.markets>',
    to,
    ...email,
    'o:tag': withExtraTags(tag, extraTags),
    'o:tracking': true,
  }
  const mg = initMailgun().messages()
  const result = await tryOrLogError(mg.send(data))
  if (result != null) {
    log(`Sent html email ${tag}`, { mailgunId: result.id })
  }
  return result
}

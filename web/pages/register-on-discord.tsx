import { TRADE_TERM } from 'common/envs/constants'
import { useRouter } from 'next/router'
import { useState } from 'react'
import { Button } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Title } from 'web/components/widgets/title'
import { usePrivateUser } from 'web/hooks/use-user'
import { registerDiscordId } from 'web/lib/api/api'
import { firebaseLogin } from 'web/lib/firebase/users'

const SUCCESS_MESSAGE = `Success! You can now ${TRADE_TERM} with our discord bot using emoji reactions. You can close this page.`
export default function RegisterOnDiscord() {
  const router = useRouter()
  const privateUser = usePrivateUser()
  const [error, setError] = useState<string>('')
  const [status, setStatus] = useState<string>('')
  const [submitting, setSubmitting] = useState(false)
  const discordId =
    typeof router.query.discordId === 'string' ? router.query.discordId : ''

  // Linking lets that Discord account trade as you, so it only happens on an
  // explicit click, never just by opening a link someone sent you.
  const register = async () => {
    setError('')
    setSubmitting(true)
    await registerDiscordId({ discordId })
      .then(() => setStatus(SUCCESS_MESSAGE))
      .catch((e) => setError(e.message))
    setSubmitting(false)
  }

  if (privateUser === undefined || !router.isReady) {
    return <LoadingIndicator />
  }
  return (
    <Page trackPageView={'register with discord bot page'}>
      <Col className={'p-2'}>
        <Title>Register with our Discord Bot</Title>
        {!discordId ? (
          <Col className="gap-4 p-1 text-xl">
            No discord id provided, try to {TRADE_TERM} again with the bot.
          </Col>
        ) : !privateUser ? (
          <Button color={'gradient'} onClick={firebaseLogin}>
            Sign in
          </Button>
        ) : status ? (
          <Col className="gap-4 p-1 text-xl">{status}</Col>
        ) : (
          <Col className="gap-4 p-1">
            <div className="text-lg">
              Link Discord account {discordId} to your Manifold account? That
              Discord account will be able to {TRADE_TERM} with your mana. Only
              continue if you started this from our Discord bot yourself.
            </div>
            {error && <Row className="text-scarlet-600">{error}</Row>}
            <Row>
              <Button color={'green'} loading={submitting} onClick={register}>
                Link my Discord account
              </Button>
            </Row>
          </Col>
        )}
        <Row className={'text-ink-600 mt-12 gap-1 text-sm'}>
          Questions? come by our
          <a
            className={'text-primary-700'}
            href="https://discord.com/invite/eHQBNBqXuh"
          >
            Discord
          </a>
        </Row>
      </Col>
    </Page>
  )
}

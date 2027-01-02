import clsx from 'clsx'

import { firebaseLogin } from 'web/lib/firebase/users'
import { withTracking } from 'web/lib/service/analytics'
import { Button } from './button'
import { PlayMoneyDisclaimer } from '../play-money-disclaimer'
import { Col } from '../layout/col'
import { Row } from 'web/components/layout/row'

// Where the button sits, so sign-up clicks can be told apart by page.
const signUp = (location: string) =>
  withTracking(firebaseLogin, 'click sign up button', { location })

export const SidebarSignUpButton = (props: {
  className?: string
  location?: string
  onSignUp?: () => void
}) => {
  const { className, location = 'sidebar' } = props

  return (
    <Col className={clsx('mt-4', className)}>
      <Button
        color="gradient"
        size="xl"
        onClick={props.onSignUp ?? signUp(location)}
        className="w-full"
      >
        Sign up
      </Button>
      <PlayMoneyDisclaimer />
    </Col>
  )
}

export const SignUpButton = (props: {
  className?: string
  location: string
}) => {
  const { className, location } = props

  return (
    <Button
      color="gradient"
      size="md"
      onClick={signUp(location)}
      className={className}
    >
      Sign up
    </Button>
  )
}

export const GoogleSignInButton = (props: { onClick: () => any }) => {
  return (
    <Button
      onClick={props.onClick}
      color={'gradient-pink'}
      size={'lg'}
      className=" whitespace-nowrap  shadow-sm outline-2 "
    >
      <Row className={'items-center gap-2 p-2'}>
        <img
          src="/google.svg"
          alt=""
          width={24}
          height={24}
          className="rounded-full bg-white"
        />
        <span>Sign in with Google</span>
      </Row>
    </Button>
  )
}

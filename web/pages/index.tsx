import { redirectIfLoggedIn } from 'web/lib/firebase/server-auth'
import { useReturnAfterSignIn } from 'web/hooks/use-return-after-sign-in'
import BrowsePage from './browse'

export const getServerSideProps = redirectIfLoggedIn('/home', async (_) => {
  return {
    props: {},
  }
})

export default function Index() {
  useReturnAfterSignIn()
  return <BrowsePage />
}

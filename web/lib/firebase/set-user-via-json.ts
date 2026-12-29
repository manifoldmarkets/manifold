import { Auth, updateCurrentUser, User } from 'firebase/auth'
import { getFirebaseAuth } from './auth'

// The website's copy of common/firebase-auth.ts, which explains how this works
// and which the native app still uses. A file in common/ gets the repo's other
// version of the Firebase SDK, so importing that one here sends every visitor
// Firebase Auth twice.

interface AuthInternal extends Auth {
  persistenceManager?: {
    fullUserKey: string
    getCurrentUser: () => Promise<User | null>
    persistence: {
      _set: (k: string, obj: User) => Promise<void>
    }
  }
}

/** Signs the site in as the user the native app handed over. */
export const setFirebaseUserViaJson = async (deserializedUser: User) => {
  try {
    const auth = getFirebaseAuth() as AuthInternal
    const { persistenceManager } = auth
    if (!persistenceManager) {
      console.warn('Persistence not found on Firebase, not setting user.')
      return
    }
    const { persistence, fullUserKey } = persistenceManager
    await persistence._set(fullUserKey, deserializedUser)
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const fbUser = (await persistenceManager.getCurrentUser())!
    await fbUser?.getIdToken() // forces a refresh if necessary
    await updateCurrentUser(auth, fbUser)
    console.log('successfully set user via json', fbUser.displayName)
    return fbUser
  } catch (e) {
    const webView = (window as any).ReactNativeWebView
    webView?.postMessage(
      JSON.stringify({
        type: 'error',
        data: `Error setting Firebase user: ${e}`,
      })
    )
    console.error('deserializing', e)
    return null
  }
}

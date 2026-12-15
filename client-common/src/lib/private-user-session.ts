import type { PrivateUser } from 'common/user'

type Snapshot = { sequence: number; user: PrivateUser }

// Auth may wait for a JWT before applying its read. Order by request start,
// but only advance the applied sequence on success, even for equal profiles.
export function createPrivateUserSession(
  uid: string,
  setPrivateUser: (user: PrivateUser) => void
) {
  let started = 0
  let latest: Snapshot | undefined
  return {
    uid,
    async read(getPrivateUser: () => Promise<PrivateUser | null>) {
      const sequence = ++started
      const user = await getPrivateUser()
      if (user?.id === uid) return { sequence, user }
    },
    apply(snapshot: Snapshot) {
      if (!latest || snapshot.sequence > latest.sequence) {
        latest = snapshot
        setPrivateUser(snapshot.user)
      }
      return latest.user
    },
  }
}

export type PrivateUserSession = ReturnType<typeof createPrivateUserSession>

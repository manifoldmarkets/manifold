import { useEffect, useState } from 'react'
import { ManaPayTxn } from 'common/txn'
import { sortBy, uniqBy } from 'lodash'
import { useEvent } from 'client-common/hooks/use-event'
import { buildArray } from 'common/util/array'
import { api } from 'web/lib/api/api'

// Stays undefined until the payments have loaded.
const newestFirst = (payments: ManaPayTxn[] | undefined) =>
  payments && sortBy(payments, (txn) => -txn.createdTime)

export const useManaPayments = (userId?: string) => {
  const [manaPayments, setManaPayments] = useState<ManaPayTxn[] | undefined>(
    undefined
  )
  const [failed, setFailed] = useState(false)
  const load = useEvent(() => {
    if (!userId) return

    setFailed(false)
    Promise.all([
      api('txns', { category: 'MANA_PAYMENT', fromId: userId }),
      api('txns', { category: 'MANA_PAYMENT', toId: userId }),
    ])
      .then(([from, to]) => {
        setManaPayments(
          (p) => uniqBy(buildArray(p, from, to), 'id') as ManaPayTxn[]
        )
      })
      .catch((e) => {
        console.error('Failed to load payments', e)
        setFailed(true)
      })
  })

  useEffect(() => {
    load()
  }, [userId])

  return { payments: newestFirst(manaPayments), failed, load }
}

export const useAllManaPayments = () => {
  const [manaPayments, setManaPayments] = useState<ManaPayTxn[] | undefined>(
    undefined
  )
  const [failed, setFailed] = useState(false)
  const load = useEvent(() => {
    setFailed(false)
    api('txns', { category: 'MANA_PAYMENT' })
      .then((payments) => {
        setManaPayments(
          (p) => uniqBy(buildArray(p, payments), 'id') as ManaPayTxn[]
        )
      })
      .catch((e) => {
        console.error('Failed to load payments', e)
        setFailed(true)
      })
  })

  useEffect(() => {
    load()
  }, [])

  return { payments: newestFirst(manaPayments), failed, load }
}

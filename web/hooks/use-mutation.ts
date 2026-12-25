import { useCallback, useState } from 'react'

// simplified version of react-query useMutation
export const useMutation = <T extends Array<unknown>, R>(
  fn: (...props: T) => Promise<R>,
  options?: {
    onSuccess?: (data: R) => void
    onError?: (error: unknown) => void
  }
) => {
  const { onSuccess, onError } = options ?? {}
  // A second call can start before the first is done.
  const [running, setRunning] = useState(0)
  const [error, setError] = useState<unknown | null>(null)
  const [data, setData] = useState<R | null>(null)

  const mutate = useCallback(
    async (...props: T) => {
      setRunning((n) => n + 1)
      setError(null)
      try {
        const data = await fn(...props)
        setData(data)
        onSuccess?.(data)
        return data
      } catch (error) {
        setError(error)
        onError?.(error)
      } finally {
        setRunning((n) => n - 1)
      }
    },
    [fn, onError, onSuccess]
  )

  return { mutate, data, isLoading: running > 0, error }
}

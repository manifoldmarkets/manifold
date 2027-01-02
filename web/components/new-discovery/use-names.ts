import { useState, useEffect } from 'react'
export function useNames(
  key: string,
  initial: string[],
  valid: (s: string) => boolean
) {
  const [values, setValues] = useState(initial)
  const [memoryOnly, setMemoryOnly] = useState(false)
  useEffect(() => {
    function read() {
      try {
        const raw: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
        if (Array.isArray(raw))
          setValues([
            ...new Set(
              raw.filter((v): v is string => typeof v === 'string' && valid(v))
            ),
          ])
      } catch {
        setMemoryOnly(true)
      }
    }
    read()
    const sync = (e: StorageEvent) => {
      if (e.key === key) read()
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key])
  function save(next: string[]) {
    setValues(next)
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      setMemoryOnly(true)
    }
  }
  return [values, save, memoryOnly] as const
}

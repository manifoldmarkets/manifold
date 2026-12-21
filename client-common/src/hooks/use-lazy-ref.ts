import { MutableRefObject, useRef } from 'react'

const unset = Symbol('unset')

/** A ref whose first value is made once, rather than on every render as
 * useRef(init()) makes it. */
export const useLazyRef = <T>(init: () => T): MutableRefObject<T> => {
  const ref = useRef<T | typeof unset>(unset)
  if (ref.current === unset) ref.current = init()
  return ref as MutableRefObject<T>
}

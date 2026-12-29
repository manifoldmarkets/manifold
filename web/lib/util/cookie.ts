type CookieOptions = string[][]

const encodeCookie = (name: string, val: string) => {
  return `${name}=${encodeURIComponent(val)}`
}

// Undefined for a cookie whose value is not valid percent-encoding (a cut-off
// escape, say). Such a cookie is treated as absent: one unreadable cookie must
// not make every other cookie unreadable, or the whole request fail.
const decodeCookie = (cookie: string) => {
  const parts = cookie.trim().split('=')
  const rest = parts.slice(1).join('') // there may be more = in the value
  try {
    return [parts[0], decodeURIComponent(rest)] as const
  } catch {
    return undefined
  }
}

export const setCookie = (name: string, val: string, opts?: CookieOptions) => {
  const parts = [encodeCookie(name, val)]
  if (opts != null) {
    parts.push(...opts.map((opt) => opt.join('=')))
  }
  const cookie = parts.join('; ')
  document.cookie = cookie
}

// Note that this intentionally ignores the case where multiple cookies have
// the same name but different paths. Hopefully we never need to think about it.
export const getCookiesFromString = (cookiesStr: string) => {
  const data = cookiesStr.trim()
  if (!data) {
    return {}
  } else {
    return Object.fromEntries(
      data
        .split(';')
        .map(decodeCookie)
        .filter(
          (cookie): cookie is readonly [string, string] => cookie !== undefined
        )
    )
  }
}

export const getCookie = (cookie: string): string | undefined => {
  let cookies: string
  try {
    cookies = document.cookie
  } catch {
    // Using cookies throws in an iframe sandboxed without allow-same-origin,
    // and an embedded market can be in one.
    return undefined
  }
  return getCookiesFromString(cookies)[cookie]
}

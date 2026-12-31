// Builds `name <address>` for an email header. In an unquoted name, characters
// like , < and @ are read as part of the address list, so a name could add or
// change an address. Plain names stay as they are; anything else is quoted.
export const emailAddress = (name: string, address: string) => {
  const oneLine = name.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
  const safe = /^[\p{L}\p{M}\p{N} '_-]+$/u.test(oneLine)
    ? oneLine
    : `"${oneLine.replace(/["\\]/g, '\\$&')}"`
  return `${safe} <${address}>`
}

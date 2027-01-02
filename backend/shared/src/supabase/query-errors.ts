import { isError } from 'lodash'

// What a failed query may tell the logs. pg-promise fills the values into the
// SQL and hangs that SQL on the error, and Postgres repeats the row or key that
// failed in the error's detail: bank details, emails, messages. These take the
// values out and keep what finds the fault.

const MAX_QUERY = 1000
// Past this, only the start is looked at: a bulk write is all values anyway.
const MAX_READ = 100_000

// Everything SQL spells differently from its own words: names (whole, so that
// t1 is no number), pg-promise's $1, dollar quotes, numbers, quotes, comments.
const TOKEN =
  /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\$\d+|\$\w*\$|\.?\d[\w.]*|'|"|--|\/\*/g

// Where the text that opened with `quote` just before `from` ends, or -1.
const endOfQuote = (
  sql: string,
  from: number,
  quote: string,
  backslashes = false
): number => {
  for (let i = from; ; ) {
    const end = sql.indexOf(quote, i)
    if (end === -1) return -1
    if (backslashes) {
      const slash = sql.indexOf('\\', i)
      if (slash !== -1 && slash < end) {
        i = slash + 2
        continue
      }
    }
    // A doubled quote is one inside the text.
    if (quote.length > 1 || sql[end + 1] !== quote) return end + quote.length
    i = end + 2
  }
}

/**
 * The SQL with every value in it as `?`. If Postgres hasn't `parsed` it, a
 * stray quote can have turned text and SQL inside out: then only its start, up
 * to the first value.
 */
export const queryWithoutValues = (query: unknown, parsed: boolean) => {
  // Server-side formatting passes { text, values }.
  const text = (query as { text?: unknown } | undefined)?.text ?? query
  if (typeof text !== 'string') return undefined
  const sql = text.slice(0, MAX_READ)

  let out = ''
  let start: string | undefined
  let whole = parsed && sql.length === text.length
  let last = 0
  let word = ''
  TOKEN.lastIndex = 0
  for (let m = TOKEN.exec(sql); m; m = TOKEN.exec(sql)) {
    const [token] = m
    let end = TOKEN.lastIndex
    let shown = token
    if (token === "'") {
      const escaped = /^e$/i.test(word) && last === m.index
      end = endOfQuote(sql, end, token, escaped)
      shown = '?'
    } else if (/^\$\w*\$$/.test(token)) {
      end = endOfQuote(sql, end, token)
      shown = '?'
    } else if (/^(\.?\d|true$|false$)/i.test(token)) {
      shown = '?'
    } else if (token === '"') {
      end = endOfQuote(sql, end, token)
      shown = sql.slice(m.index, end === -1 ? undefined : end)
    } else if (token === '--' || token === '/*') {
      const close = token === '--' ? '\n' : '*/'
      const at = sql.indexOf(close, end)
      end = at === -1 ? sql.length : at + close.length
      shown = ' '
    }
    if (end === -1) {
      // It never closes, so nothing after its opening quote can be trusted.
      whole = false
      end = sql.length
      shown = '?'
    }
    out += sql.slice(last, m.index)
    // A cut-off query may have an open quote anywhere after its first quoted
    // value. A plain number before that can't hide one.
    if (shown === '?' && /['"$]/.test(token)) start ??= out + '?'
    out += shown
    word = token
    last = end
    TOKEN.lastIndex = end
  }
  out += sql.slice(last)

  return (whole ? out : start === undefined ? out : `${start}…`)
    .replace(/\s+/g, ' ')
    .replace(/\?(?:, ?\?)+/g, '?, …')
    .trim()
    .slice(0, MAX_QUERY)
}

type PgError = Error & {
  /** Set on what Postgres itself answers. */
  severity?: string
  code?: unknown
  /** The SQL, on whatever pg-promise rejects a query with. */
  query?: unknown
  where?: string
}

// Where the values are: Postgres' own words on the failing row, key or input,
// pg-promise's parameters, and the rows of a query that returned too many.
const VALUE_KEYS = [
  'detail',
  'where',
  'internalQuery',
  'params',
  'values',
  'result',
]

// The part of the SQL a syntax error names, when it can only be SQL.
const PLAIN_SQL =
  /^"(\W{1,3}|and|as|by|from|group|having|in|into|join|limit|offset|on|or|order|returning|select|set|union|values|where|with)"$/i

// Whether Postgres got past reading the SQL, so its quotes are what they seem:
// it answered with rows (pg-promise's `received`), or with some other error.
const isParsed = (err: PgError) =>
  'received' in err || (!!err.severity && err.code !== '42601')

/**
 * Takes the values out of a database error, in place and before its caller
 * gets it, so that they stay out of every log it ends up in. Its code, table,
 * column and constraint stay, and its query without the values. Code that asks
 * for `detail` and the like still gets them: only copying and printing the
 * error skips them. Returns the failed `query` without its values, and which of
 * our own Postgres functions (a trigger's, say) it failed in.
 */
export const hideQueryValues = (err: unknown, query: unknown) => {
  if (!isError(err)) return { query: queryWithoutValues(query, false) }
  const e = err as PgError
  const parsed = isParsed(e)
  if (e.severity || e.query !== undefined) {
    for (const key of VALUE_KEYS)
      if (key in e) Object.defineProperty(e, key, { enumerable: false })
    e.query = queryWithoutValues(e.query, parsed)
  }
  // These two quote what Postgres couldn't read. Others quote only names.
  if (e.severity && /^(22|42601)/.test(String(e.code))) {
    const message = e.message.replace(/"(?:[^]*"|[^]*$)/, (quoted) =>
      e.code === '42601' && PLAIN_SQL.test(quoted) ? quoted : '"…"'
    )
    // The stack starts with the message.
    e.stack = e.stack?.replace(e.message, () => message)
    e.message = message
  }
  return {
    query: queryWithoutValues(query, parsed),
    // The other lines of `where` can hold a function's SQL, values and all.
    inFunctions: e.severity
      ? e.where?.match(/^PL\/pgSQL function .*/gm) ?? undefined
      : undefined,
  }
}

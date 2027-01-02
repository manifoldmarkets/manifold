// A save can finish revalidating the market after its websocket event
// and later edits or a deletion have already reached this tab. Track only
// outstanding HTTP saves. Annotation ids are unique across contracts.
const pending = new Map<number, symbol>()

export const observeChartChange = (id: number) => {
  pending.delete(id)
}

export async function latestChartEdit<T>(
  id: number,
  request: () => Promise<T>
) {
  const ticket = Symbol()
  pending.set(id, ticket)
  try {
    const result = await request()
    return pending.get(id) === ticket ? result : undefined
  } finally {
    if (pending.get(id) === ticket) pending.delete(id)
  }
}

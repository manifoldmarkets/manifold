// A Manifold TV event can show the live election board (the /election map,
// race movers, watchlist and trades) under its stream instead of one market.
// The schedule stores this id in tv_schedule.contract_id, which is free text
// with no foreign key, in place of a market id.
export const TV_ELECTION_BOARD_ID = 'election'

// What a scheduler types in the market box to get the board: "election", or
// a pasted link whose last path segment is /election. The modal already
// reduces links to that segment; this repeats it so the API accepts either.
export function isTVElectionBoardInput(slug: string) {
  const segment =
    slug
      .trim()
      .split('?')[0]
      .split('#')[0]
      .replace(/\/+$/, '')
      .split('/')
      .pop() ?? ''
  return ['election', 'elections'].includes(segment.toLowerCase())
}

export const isTVElectionBoard = (contractId: string | null | undefined) =>
  contractId === TV_ELECTION_BOARD_ID

export type TVSource = 'youtube' | 'twitch' | 'twitter'

// Reads the stream out of a pasted link, including the youtube.com/live/ links
// YouTube's Share button gives for a live stream. Undefined for anything else,
// such as a bare id or a link that is still being typed.
export function parseTVStreamUrl(
  url: string
): { source: TVSource; streamId: string } | undefined {
  const youtube = url.match(
    /(?:youtu\.be\/|youtube\.com\/(?:(?:embed|v|live|shorts)\/|watch\?(?:.+&)?v=))([\w-]{11})(?![\w-])/
  )
  if (youtube) return { source: 'youtube', streamId: youtube[1] }
  const twitch = url.match(/twitch\.tv\/(\w+)/)
  if (twitch) return { source: 'twitch', streamId: twitch[1] }
  const twitter = url.match(/(?:twitter|\bx)\.com\/\w+\/status\/(\d+)/)
  if (twitter) return { source: 'twitter', streamId: twitter[1] }
  return undefined
}

// Use the regional zone on both sides of midnight and daylight-saving changes.
const timeZone = 'America/Los_Angeles'
const dateFmt = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone,
})
export const day = (t: number) => dateFmt.format(t)
export const formatTime = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  timeZone,
})
const zoneFmt = new Intl.DateTimeFormat('en-US', {
  timeZone,
  timeZoneName: 'short',
})
export const zone = (t: number) =>
  zoneFmt.formatToParts(t).find((part) => part.type === 'timeZoneName')
    ?.value ?? 'PT'

const inputFormat = new Intl.DateTimeFormat('en-US', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})
export function pacificInput(time: number) {
  const parts = Object.fromEntries(
    inputFormat.formatToParts(time).map(({ type, value }) => [type, value])
  )
  return (
    parts.year +
    '-' +
    parts.month +
    '-' +
    parts.day +
    'T' +
    parts.hour +
    ':' +
    parts.minute +
    ':' +
    parts.second
  )
}

// A datetime-local field has no time zone. Round-trip both Pacific offsets
// so spring's missing hour is rejected and fall's repeated hour is selectable.
export function pacificInstants(input: string) {
  const value = input.length === 16 ? input + ':00' : input
  return ['-07:00', '-08:00']
    .map((offset) => Date.parse(value + offset))
    .filter((time) => Number.isFinite(time) && pacificInput(time) === value)
}

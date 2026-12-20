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

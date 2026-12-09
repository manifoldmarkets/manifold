// The API calendar includes unofficial and team events with no tour identifier.
// Match season, event ID, calendar name and individual format. The 2026 PGA
// TOUR FedExCup regular-season/playoff and Fall schedules identify the events.
// Exclude team formats, Q-School and the unofficial post-season invitations.
type PgaSeason = Readonly<Record<number, { name: string; zone: string }>>
export const officialPgaSchedules: Readonly<
  Partial<Record<number, PgaSeason>>
> = {
  2026: {
    7: { name: 'Sony Open in Hawaii', zone: 'Pacific/Honolulu' },
    8: { name: 'The American Express', zone: 'America/Los_Angeles' },
    9: { name: 'Farmers Insurance Open', zone: 'America/Los_Angeles' },
    10: { name: 'WM Phoenix Open', zone: 'America/Phoenix' },
    11: { name: 'AT&T Pebble Beach Pro-Am', zone: 'America/Los_Angeles' },
    12: { name: 'The Genesis Invitational', zone: 'America/Los_Angeles' },
    13: {
      name: 'Cognizant Classic in The Palm Beaches',
      zone: 'America/New_York',
    },
    14: {
      name: 'Arnold Palmer Invitational presented by Mastercard',
      zone: 'America/New_York',
    },
    15: { name: 'Puerto Rico Open', zone: 'America/Puerto_Rico' },
    16: { name: 'THE PLAYERS Championship', zone: 'America/New_York' },
    17: { name: 'Valspar Championship', zone: 'America/New_York' },
    18: { name: "Texas Children's Houston Open", zone: 'America/Chicago' },
    19: { name: 'Valero Texas Open', zone: 'America/Chicago' },
    20: { name: 'Masters Tournament', zone: 'America/New_York' },
    21: { name: 'RBC Heritage', zone: 'America/New_York' },
    23: { name: 'Cadillac Championship', zone: 'America/New_York' },
    24: { name: 'Truist Championship', zone: 'America/New_York' },
    25: { name: 'ONEflight Myrtle Beach Classic', zone: 'America/New_York' },
    26: { name: 'PGA Championship', zone: 'America/New_York' },
    27: { name: 'THE CJ CUP Byron Nelson', zone: 'America/Chicago' },
    28: { name: 'Charles Schwab Challenge', zone: 'America/Chicago' },
    29: {
      name: 'the Memorial Tournament presented by Workday',
      zone: 'America/New_York',
    },
    30: { name: 'RBC Canadian Open', zone: 'America/Toronto' },
    31: { name: 'U.S. Open', zone: 'America/New_York' },
    32: { name: 'Travelers Championship', zone: 'America/New_York' },
    33: { name: 'John Deere Classic', zone: 'America/Chicago' },
    34: { name: 'Genesis Scottish Open', zone: 'Europe/London' },
    35: { name: 'ISCO Championship', zone: 'America/New_York' },
    36: { name: 'The Open Championship', zone: 'Europe/London' },
    37: {
      name: 'Corales Puntacana Championship',
      zone: 'America/Santo_Domingo',
    },
    38: { name: '3M Open', zone: 'America/Chicago' },
    39: { name: 'Rocket Classic', zone: 'America/New_York' },
    40: { name: 'Wyndham Championship', zone: 'America/New_York' },
    41: { name: 'FedEx St. Jude Championship', zone: 'America/Chicago' },
    42: { name: 'BMW Championship', zone: 'America/Chicago' },
    43: { name: 'TOUR Championship', zone: 'America/New_York' },
    6896: { name: 'Biltmore Championship Asheville', zone: 'America/New_York' },
    6898: { name: 'Bank of Utah Championship', zone: 'America/Denver' },
    6899: { name: 'Baycurrent Classic', zone: 'Asia/Tokyo' },
    6900: {
      name: 'Butterfield Bermuda Championship',
      zone: 'Atlantic/Bermuda',
    },
    6901: { name: 'VidantaWorld Mexico Open', zone: 'America/Mexico_City' },
    6902: {
      name: 'World Wide Technology Championship',
      zone: 'America/Mazatlan',
    },
    6903: {
      name: 'Austin Championship presented by Compliance Solutions',
      zone: 'America/Chicago',
    },
    6904: { name: 'The RSM Classic', zone: 'America/New_York' },
  },
}

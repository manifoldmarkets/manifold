export type Theme = {
  palette: 'Manifold' | 'Press' | 'Midnight' | 'Courtside'
  type: 'Modern' | 'Serif'
  backdrop: 'Plain' | 'Glow' | 'Grid'
  accent: 'Indigo' | 'Ocean' | 'Amber'
}
export const defaultTheme: Theme = {
  palette: 'Manifold',
  type: 'Modern',
  backdrop: 'Glow',
  accent: 'Indigo',
}
export const presets: Theme[] = [
  defaultTheme,
  { palette: 'Press', type: 'Serif', backdrop: 'Plain', accent: 'Ocean' },
  { palette: 'Midnight', type: 'Modern', backdrop: 'Grid', accent: 'Indigo' },
  { palette: 'Courtside', type: 'Modern', backdrop: 'Plain', accent: 'Amber' },
]
const palettes = {
  Manifold: {
    paper: '#F9FAFF',
    ink: '#161832',
    slate: '#555E7A',
    rule: '#D3D7EB',
    dial: '#FFFFFF',
    dark: false,
  },
  Press: {
    paper: '#F8F6EF',
    ink: '#142224',
    slate: '#536361',
    rule: '#CCD1C8',
    dial: '#FFFEF9',
    dark: false,
  },
  Midnight: {
    paper: '#101425',
    ink: '#F6F7FF',
    slate: '#B6BFDA',
    rule: '#353C57',
    dial: '#1A2037',
    dark: true,
  },
  Courtside: {
    paper: '#092F29',
    ink: '#FAF8EA',
    slate: '#B6D2C6',
    rule: '#36584D',
    dial: '#124039',
    dark: true,
  },
}
const accents = {
  Indigo: ['#4744CF', '#B1B0FF'],
  Ocean: ['#116279', '#72DCFF'],
  Amber: ['#935306', '#FFDB75'],
}
export function palette(theme: Theme) {
  const base = palettes[theme.palette]
  const accent = accents[theme.accent][Number(base.dark)]
  const yes = base.dark ? '#6CE3B5' : '#006D59'
  const no = base.dark ? '#FFA28B' : '#B64327'
  const series = [
    accent,
    yes,
    no,
    ...Object.entries(accents)
      .filter(([k]) => k !== theme.accent)
      .map(([, v]) => v[Number(base.dark)]),
    ...(base.dark
      ? ['#FF9FC5', '#C3DB76', '#E3A3FB']
      : ['#AD2657', '#637418', '#8238A9']),
  ]
  return { ...base, accent, yes, no, series }
}

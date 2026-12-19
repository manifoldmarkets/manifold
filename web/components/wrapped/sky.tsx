// The same folded bird is used on the cover and the exported recap card.
// Keep its fills inline so that the SVG can be saved without a stylesheet.
export function Crane({ id }: { id: string }) {
  const folds = [
    ['#ffb1ed', '#9639ef', 'M102 302 275 40 304 276Z'],
    ['#8043eb', '#401bad', 'M275 40 392 292 303 283Z'],
    ['#f5f3ff', '#9975ff', 'M237 325 553 130 473 398Z'],
    ['#b5a4ff', '#4923c4', 'M553 130 558 197 473 398Z'],
    ['#fffaff', '#bba7ff', 'M553 130 639 201 558 197Z'],
    ['#a394ff', '#7044d6', 'M558 197 639 201 551 218Z'],
    ['#d4ccff', '#8565ff', 'M16 278 261 264 324 424Z'],
    ['#6a34ee', '#321598', 'M16 278 268 348 324 424Z'],
    ['#ffffff', '#c7baff', 'M101 100 473 398 310 441Z'],
    ['#bba5ff', '#7650f9', 'M101 100 310 441 202 366Z'],
    ['#8972ff', '#4c23cb', 'M202 366 310 441 276 450Z'],
    ['#f6f2ff', '#946eff', 'M276 450 310 441 473 398Z'],
  ]
  return (
    <g>
      <defs>
        {folds.map(([light, dark], i) => (
          <linearGradient
            key={i}
            id={id + i}
            x1="0"
            y1="0"
            x2={i % 2 ? '25%' : '85%'}
            y2="100%"
          >
            <stop stopColor={light} />
            <stop offset="1" stopColor={dark} />
          </linearGradient>
        ))}
      </defs>
      {folds.map(([, , d], i) => (
        <path
          key={i}
          d={d}
          fill={`url(#${id + i})`}
          stroke="#f7f3ff"
          strokeOpacity=".32"
          strokeWidth=".7"
        />
      ))}
      <path
        d="M101 100 473 398 310 441 M237 209 275 40 M413 217 553 130 639 201"
        stroke="white"
        fill="none"
        strokeOpacity=".75"
        strokeWidth="1.5"
      />
    </g>
  )
}

export const sparkle = 'M0 -22 Q2 -2 17 0 Q2 2 0 22 Q-2 2 -17 0 Q-2 -2 0 -22Z'

export function NightSky() {
  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      aria-hidden
    >
      <svg width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <pattern
            width="550"
            height="450"
            id="stars"
            patternUnits="userSpaceOnUse"
          >
            {Array.from({ length: 74 }, (_, i) => (
              <circle
                key={i}
                cx={(i * i * 41 + 7 * i) % 551}
                cy={(i * 137 + 17) % 449}
                r={i % 6 === 0 ? 1.4 : 0.8}
                fill="#edeaff"
                opacity={0.15 + (i % 7) / 13}
              />
            ))}
          </pattern>
          <filter id="grain">
            <feTurbulence
              type="fractalNoise"
              baseFrequency=".85"
              numOctaves="3"
              stitchTiles="stitch"
            />
          </filter>
          <pattern
            id="paper"
            width="160"
            height="160"
            patternUnits="userSpaceOnUse"
          >
            <rect width="160" height="160" filter="url(#grain)" opacity=".07" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#stars)" />
        <rect width="100%" height="100%" fill="url(#paper)" />
      </svg>
    </div>
  )
}

export function Flight() {
  return (
    <svg
      viewBox="0 0 720 660"
      fill="none"
      className="pointer-events-none w-full overflow-visible"
      aria-hidden
    >
      <defs>
        <linearGradient id="sunset" x1=".4" x2=".6" y2="1">
          <stop stopColor="#ffda89" />
          <stop offset=".32" stopColor="#ff8178" />
          <stop offset=".64" stopColor="#fc499a" />
          <stop offset="1" stopColor="#6e22cb" stopOpacity=".1" />
        </linearGradient>
        <linearGradient id="orbit" x1="0" y1="1" x2=".9" y2="0">
          <stop stopColor="#7242ff" />
          <stop offset=".46" stopColor="#ff85fc" />
          <stop offset="1" stopColor="#ffde9c" />
        </linearGradient>
        <radialGradient id="horizon">
          <stop stopColor="#cf37fb" stopOpacity=".62" />
          <stop offset="1" stopColor="#6024fa" stopOpacity="0" />
        </radialGradient>
        <clipPath id="disk">
          <circle cx="379" cy="314" r="226" />
        </clipPath>
      </defs>
      <circle cx="380" cy="341" r="485" fill="url(#horizon)" />
      <circle
        cx="379"
        cy="314"
        r="256"
        stroke="#d69ffb"
        strokeDasharray="2 9"
        strokeOpacity=".65"
      />
      <circle cx="379" cy="314" r="226" fill="url(#sunset)" />
      <g clipPath="url(#disk)">
        {Array.from({ length: 22 }, (_, i) => (
          <path
            key={i}
            d={`M130 ${325 + i * 10}h480`}
            stroke="#321557"
            strokeWidth={1 + i * 0.38}
            opacity=".7"
          />
        ))}
        <rect width="100%" height="100%" fill="url(#paper)" opacity=".9" />
      </g>
      <ellipse
        cx="368"
        cy="327"
        rx="370"
        ry="108"
        transform="rotate(-28 368 327)"
        stroke="url(#orbit)"
        strokeWidth="1.5"
      />
      <g className="wrapped-float">
        <g transform="translate(11 119) rotate(-9 335 252)">
          <Crane id="wing" />
        </g>
      </g>
      <path
        d="M46 510 C74 563 241 529 421 433 S723 219 693 153"
        stroke="url(#orbit)"
        strokeWidth="2.2"
      />
      <circle cx="564" cy="346" r="8" fill="#fff7ca" />
      <circle cx="132" cy="165" r="5" fill="#ff7dc0" />
      <circle cx="327" cy="589" r="4" fill="#b396ff" />
      <g fill="#fff8d7">
        <path d={sparkle} transform="translate(151 99) scale(1.3)" />
        <path d={sparkle} transform="translate(603 419) scale(1.6)" />
        <path d={sparkle} transform="translate(628 446) scale(.57)" />
        <path d={sparkle} transform="translate(109 463) scale(.8)" />
        <path d={sparkle} transform="translate(555 60) scale(.7)" />
      </g>
      <path d={sparkle} transform="translate(47 254)" fill="#b896ff" />
      <path d={sparkle} transform="translate(481 562)" fill="#ff99df" />
    </svg>
  )
}

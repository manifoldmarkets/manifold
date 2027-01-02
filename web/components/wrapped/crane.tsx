// Use the 24 × 24 coordinates from LogoIcon, omitting the raised rear wing.
// Keep the gradients in the SVG so the exported card can render on its own.
export function Crane({ id }: { id: string }) {
  const folds = [
    // Tail
    ['#eadfff', '#916afa', 'M14.344 20 16.394 13.815 22 12.638Z'],
    ['#9e81ff', '#512ad5', 'M14.344 20 16.07 14.79 22 12.638Z'],
    // Beak and neck
    ['#fffaff', '#c7b4ff', 'M2 9.082 4.274 6.528 4.474 8.856Z'],
    ['#f2eaff', '#9070ff', 'M4.274 6.528 10.071 13.389 5.249 17.095Z'],
    ['#ad91fc', '#5127ca', 'M4.274 6.528 10.071 13.389 8.605 14.53Z'],
    // Front wing and folded underside
    ['#ffffff', '#c9baff', 'M5.249 17.095 18.718 6.803 9.796 18.548Z'],
    ['#c7b6ff', '#7952ee', 'M9.796 18.548 18.718 6.803 14.344 20Z'],
    ['#9062ef', '#4724be', 'M9.796 18.548 12.395 15.067 14.344 20Z'],
  ]
  return (
    <g
      stroke="#faf5ff"
      strokeWidth=".035"
      strokeLinejoin="round"
      strokeOpacity=".55"
    >
      <defs>
        {folds.map(([light, dark], i) => (
          <linearGradient key={i} id={id + i} x1=".4" y1="0" x2=".6" y2="1">
            <stop stopColor={light} />
            <stop offset="1" stopColor={dark} />
          </linearGradient>
        ))}
      </defs>
      {folds.map(([, , d], i) => (
        <path key={i} d={d} fill={`url(#${id + i})`} />
      ))}
      <path
        d="M2 9.082 4.274 6.528 5.249 17.095 18.718 6.803 14.344 20 5.249 17.095 M9.796 18.548 12.395 15.067 M16.394 13.815 22 12.638"
        fill="none"
        strokeWidth=".075"
        strokeOpacity=".9"
      />
    </g>
  )
}

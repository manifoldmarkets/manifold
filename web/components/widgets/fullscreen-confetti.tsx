import dynamic from 'next/dynamic'
import type { Props as ConfettiProps } from 'react-confetti'

// Shows nothing until it has loaded, or if it can't be loaded.
const Confetti = dynamic(() => import('react-confetti'), { ssr: false })

export function FullscreenConfetti(props: ConfettiProps) {
  return (
    <Confetti
      className="!fixed inset-0 !z-50"
      recycle={false}
      numberOfPieces={300}
      {...props}
    />
  )
}

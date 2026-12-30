import { useRouter } from 'next/router'
import { useEffect, useState } from 'react'
import { useTheme } from 'web/hooks/use-theme'
import { WelcomeFrame } from './welcome-frame'
import { WelcomeGuide } from './welcome-guide'
import { WelcomeIntro } from './welcome-intro'
import WelcomeTips from './welcome-tips'

export default function ExplainerPreview({ variant }: { variant: number }) {
  const router = useRouter()
  const [state, setState] = useState<'intro' | 'open' | 'tips' | 'done'>(
    router.query.intro === '1' ? 'intro' : 'open'
  )
  const close = () => setState('done')
  const { setTheme } = useTheme()
  // Reviewer shortcuts stay inside the local, read-only welcome preview.
  useEffect(() => {
    if (state !== 'open') return
    const switchExample = (event: KeyboardEvent) => {
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.repeat ||
        !/^[0-9dajkl]$/.test(event.key)
      )
        return
      if (
        !(event.target instanceof HTMLElement) ||
        event.target.closest('input,textarea,[contenteditable=true]')
      )
        return
      if (event.key === 'd' || event.key === 'a') {
        setTheme(event.key === 'd' ? 'dark' : 'auto')
        return
      }
      const next =
        event.key === 'j'
          ? 11
          : event.key === 'k'
          ? 12
          : event.key === 'l'
          ? 13
          : Number(event.key) || 10
      if (next === variant) return
      void router.replace(
        {
          pathname: router.pathname,
          query: { ...router.query, explainer: String(next) },
        },
        undefined,
        { shallow: true, scroll: false }
      )
    }
    document.addEventListener('keydown', switchExample)
    return () => document.removeEventListener('keydown', switchExample)
  }, [router, state, variant, setTheme])
  if (state === 'tips') return <WelcomeTips replay />
  if (state === 'done') return null
  return (
    <WelcomeFrame
      open
      guide
      label={
        state === 'intro' ? 'Welcome to Manifold!' : 'How predictions work'
      }
      onClose={state === 'intro' ? undefined : close}
    >
      <div className={state === 'intro' ? 'flex min-h-0 flex-col' : 'hidden'}>
        <WelcomeIntro
          replay="preview"
          active={state === 'intro'}
          onNext={() => setState('open')}
          nextLabel="Next"
          onSkip={() => setState('tips')}
        />
      </div>
      {state === 'open' && (
        <WelcomeGuide
          onBack={() => setState('intro')}
          guide="b"
          firstBet={false}
          variant={variant}
          onSkip={close}
          onNext={() => setState('tips')}
        />
      )}
    </WelcomeFrame>
  )
}

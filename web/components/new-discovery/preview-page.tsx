import clsx from 'clsx'
import { ReactNode } from 'react'
import toast, { Toaster } from 'react-hot-toast'
import { AuthContext } from '../auth-context'
import { Button } from '../buttons/button'
import { ManaCoin } from 'web/public/custom-components/manaCoin'
import { Footer } from '../footer'
import { BottomNavBar } from '../nav/bottom-nav-bar'
import Sidebar, { NavigationPreview } from '../nav/sidebar'
import { host } from './market-actions'
import type { Source } from './public-feed'

// Keep Page's grid and native navigation without mounting ResumePendingBet,
// sign-in prompts or authenticated providers on an isolated preview.
export function PreviewPage({
  source,
  member,
  home = false,
  wide,
  rail,
  children,
}: {
  source: Source
  member: boolean
  home?: boolean
  wide?: boolean
  rail?: ReactNode
  children: ReactNode
}) {
  const browse =
    '/lab/preview/browse?source=' +
    source +
    '&demo=' +
    (member ? 'member' : 'guest')
  const readOnly = () =>
    toast('Account actions are off in this preview.', { id: 'preview-account' })
  const navigation: NavigationPreview = {
    profile: member
      ? {
          username: 'demo',
          name: 'Demo',
          balance: 2450,
          cashBalance: 0,
          avatarUrl: '',
        }
      : undefined,
    homeHref: browse + '&view=home',
    onSignUp: readOnly,
    currentPage: home ? '/landing' : browse,
    accountAction: member && (
      <Button
        size="xl"
        color="gradient-pink"
        className="w-full whitespace-nowrap"
        onClick={readOnly}
      >
        Get mana <ManaCoin className="ml-1" />
      </Button>
    ),
    item: (item) => {
      if (item.name === 'Profile') return item
      if (item.name === 'Browse') return { ...item, href: browse }
      if (item.name === 'Sign in' || item.name === 'Sign out')
        return { ...item, onClick: readOnly }
      if (item.href?.startsWith('/'))
        return { ...item, href: host(source) + item.href }
      return item
    },
  }
  return (
    <AuthContext.Provider value={null}>
      <div className="bg-canvas-0 text-ink-1000 mx-auto flex min-h-screen w-full max-w-[1440px] flex-col pb-[58px] lg:grid lg:grid-cols-12 lg:pb-0">
        <Toaster position="bottom-center" containerClassName="!bottom-[70px]" />
        <div
          className="contents"
          onClickCapture={(e) => {
            if (!(e.target instanceof Element)) return
            const href = e.target.closest('a')?.getAttribute('href')
            if (href !== '/demo' && href !== '/create') return
            e.preventDefault()
            e.stopPropagation()
            if (href === '/create')
              window.open(host(source) + href, '_blank', 'noopener,noreferrer')
            else readOnly()
          }}
        >
          <Sidebar
            className="sticky top-0 hidden self-start px-2 lg:col-span-2 lg:flex"
            preview={navigation}
          />
          <BottomNavBar preview={navigation} />
        </div>
        <div
          className={clsx(
            '[&>footer]:text-ink-600 flex min-w-0 flex-1 flex-col px-2 sm:px-3 lg:px-4',
            wide ? 'lg:col-span-10' : 'lg:col-span-7'
          )}
        >
          <main id="main-content" className="flex min-w-0 flex-col">
            {children}
          </main>
          <Footer />
        </div>
        {rail && (
          <aside
            aria-label="More markets"
            className="[&_.text-ink-500]:text-ink-600 hidden min-w-0 flex-col gap-6 px-4 pt-4 lg:col-span-3 lg:flex"
          >
            {rail}
          </aside>
        )}
      </div>
    </AuthContext.Provider>
  )
}

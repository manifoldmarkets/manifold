import { ENV_CONFIG, TRADE_TERM } from 'common/envs/constants'
import { capitalize } from 'lodash'
import type { AppProps } from 'next/app'
import localFont from 'next/font/local'
import Head from 'next/head'
import { useRouter } from 'next/router'
import Script from 'next/script'
import { useEffect, useState } from 'react'
import { AuthProvider, AuthUser } from 'web/components/auth-context'
import { ResetOnAccountChange } from 'web/components/reset-on-account-change'
import { NativeMessageProvider } from 'web/components/native-message-provider'
import { Sweepstakes } from 'web/components/sweepstakes-provider'
import { OptimisticEntitlementsProvider } from 'web/hooks/use-optimistic-entitlements'
import { useHasLoaded } from 'web/hooks/use-has-loaded'
import { useIOSBodyFix } from 'web/hooks/use-ios-body-fix'
import { useMobileScrollRestoration } from 'web/hooks/use-mobile-scroll-restoration'
import { useRefreshAllClients } from 'web/hooks/use-refresh-all-clients'
import { ThemeProvider } from 'web/hooks/use-theme'
import { GoogleOneTapSetup } from 'web/lib/firebase/google-onetap-login'
import { getIsNative } from 'web/lib/native/is-native'
import { postMessageToNative } from 'web/lib/native/post-message'
import { DevtoolsDetector, setupDevtoolsDetector } from 'web/lib/util/devtools'
import '../styles/globals.css'
// If you add a font, you must add it to tailwind config as well for it to work.

// Figtree, served from the site rather than Google Fonts: next/font/google
// fetches it from Google at build time, and Turbopack in Next 16.0 fails the
// build whenever Google answers with its /l/font?kit=...&skey=... URLs
// (vercel/next.js#99114). The variable font (weights 300-900, Latin and Latin
// Extended) is from github.com/erikdkennedy/figtree at 032dfa7, under the SIL
// Open Font License (web/fonts/Figtree-OFL.txt).
const mainFont = localFont({
  src: '../fonts/figtree-variable.woff2',
  weight: '300 900',
  style: 'normal',
  display: 'swap',
  variable: '--font-main',
})

function firstLine(msg: string) {
  const newlineIndex = msg.indexOf('\n')
  if (newlineIndex === -1) {
    return msg
  }
  return msg.substring(0, newlineIndex)
}

// It can be very hard to see client logs on native, so send them manually
if (getIsNative()) {
  const log = console.log.bind(console)
  console.log = (...args) => {
    postMessageToNative('log', { args })
    log(...args)
  }
  console.error = (...args) => {
    postMessageToNative('log', { args })
    log(...args)
  }
}

function printBuildInfo() {
  // These are undefined if e.g. dev server
  if (process.env.NEXT_PUBLIC_VERCEL_ENV) {
    const env = process.env.NEXT_PUBLIC_VERCEL_ENV
    const msg = process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_MESSAGE
    const owner = process.env.NEXT_PUBLIC_VERCEL_GIT_REPO_OWNER
    const repo = process.env.NEXT_PUBLIC_VERCEL_GIT_REPO_SLUG
    const sha = process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA
    const url = `https://github.com/${owner}/${repo}/commit/${sha}`
    console.info(`Build: ${env} / ${firstLine(msg || '???')} / ${url}`)
  }
}

// ian: Required by GambleId
const useDevtoolsDetector = () => {
  const [_, setDetector] = useState<DevtoolsDetector | null>(null)
  const [isDevtoolsOpen, setIsDevtoolsOpen] = useState(false)

  useEffect(() => {
    const ignore =
      window.location.host === 'localhost:3000' ||
      process.env.NEXT_PUBLIC_FIREBASE_ENV === 'DEV'

    if (ignore) {
      return
    }
    const devtoolsDetector = setupDevtoolsDetector()
    setDetector(devtoolsDetector)

    devtoolsDetector.config.onDetectOpen = () => {
      setIsDevtoolsOpen(true)
    }

    // Start detecting right away
    devtoolsDetector.paused = false

    return () => {
      // Pause the detector when component unmounts
      devtoolsDetector.paused = true
    }
  }, [])
  return isDevtoolsOpen
}

// specially treated props that may be present in the server/static props
type ManifoldPageProps = { auth?: AuthUser }

function MyApp({ Component, pageProps }: AppProps<ManifoldPageProps>) {
  useEffect(printBuildInfo, [])
  useHasLoaded()
  useRefreshAllClients()
  useIOSBodyFix()
  useMobileScrollRestoration()

  // ian: Required by GambleId
  const devToolsOpen = false //useDevtoolsDetector()
  const router = useRouter()

  useEffect(() => {
    const handleRouteChange = (url: string) => {
      ;(window as any).dataLayer?.push({
        event: 'page_view',
        page_path: url,
        page_location: window.location.href,
        page_title: document.title,
        'gtm.start': new Date().getTime(),
      })
    }
    router.events.on('routeChangeComplete', handleRouteChange)
    return () => {
      router.events.off('routeChangeComplete', handleRouteChange)
    }
  }, [router.events])

  const title = 'Manifold'
  const description = `Manifold is a social prediction game. ${capitalize(
    TRADE_TERM
  )} on news, politics, tech, & AI with play money. Or create your own prediction market.`

  return (
    <>
      <Head>
        <title>{title}</title>

        <meta
          property="og:title"
          name="twitter:title"
          content={title}
          key="title"
        />
        <meta name="description" content={description} key="description1" />
        <meta
          property="og:description"
          name="twitter:description"
          content={description}
          key="description2"
        />
        <meta property="og:url" content="https://manifold.markets" key="url" />
        <meta property="og:site_name" content="Manifold" />
        <meta name="twitter:card" content="summary" key="card" />
        <meta name="twitter:site" content="@manifoldmarkets" />
        <meta
          name="twitter:image"
          content="https://manifold.markets/logo.png"
          key="image2"
        />
        <meta
          property="og:image"
          content="https://manifold.markets/logo-cover.png"
          key="image1"
        />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        <meta name="apple-itunes-app" content="app-id=6444136749" />
        {/* set safari overscroll/address bar to canvas-0. TODO: change based on site theme preference */}
        <meta
          name="theme-color"
          content="#1e293b"
          media="(prefers-color-scheme: dark)"
        />
        <meta
          name="theme-color"
          content="#fdfeff"
          media="(prefers-color-scheme: light)"
        />
        <link
          rel="search"
          type="application/opensearchdescription+xml"
          href="https://manifold.markets/opensearch.xml"
          title="Manifold"
        />
      </Head>
      <style>
        {`html {
          --font-main: ${mainFont.style.fontFamily};
        }`}
      </style>

      {/*
        ian: It would be nice to find a way to let people take screenshots of a crash + console log.
        One idea: just disable them for !user.sweepstakesVerified users.
        */}
      {devToolsOpen ? (
        <div
          className={'flex h-screen flex-col items-center justify-center p-4'}
        >
          You cannot use developer tools with manifold. Please close them and
          refresh.
        </div>
      ) : (
        <ThemeProvider>
          <a
            href="#main-content"
            className="focus:bg-primary-500 focus:text-ink-0 sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[9999] focus:rounded focus:px-4 focus:py-2"
          >
            Skip to main content
          </a>
          <AuthProvider serverUser={pageProps.auth}>
            <Sweepstakes>
              <NativeMessageProvider>
                <ResetOnAccountChange>
                  <OptimisticEntitlementsProvider>
                    <Component {...pageProps} />
                  </OptimisticEntitlementsProvider>
                </ResetOnAccountChange>
              </NativeMessageProvider>
            </Sweepstakes>
            {/* After the page, so the page's own effects run first. */}
            <GoogleOneTapSetup />
          </AuthProvider>
        </ThemeProvider>
      )}

      {/* Umami, for pageview analytics on https://analytics.umami.is/share/ARwUIC9GWLNyowjq/Manifold%20Markets */}
      <Script
        src="https://analytics.umami.is/script.js"
        data-website-id="ee5d6afd-5009-405b-a69f-04e3e4e3a685"
      />

      <Script
        id="gtm"
        dangerouslySetInnerHTML={{
          __html: `
  (function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','${ENV_CONFIG.googleAnalyticsId}');`,
        }}
      />
    </>
  )
}

export default MyApp

const API_DOCS_URL = 'https://docs.manifold.markets/api'

/** @type {import('next').NextConfig} */
module.exports = {
  productionBrowserSourceMaps: true,
  reactStrictMode: true,
  // eslint config moved - run `next lint` separately in CI
  modularizeImports: {
    '@heroicons/react/solid/?(((\\w*)?/?)*)': {
      transform: '@heroicons/react/solid/{{ matches.[1] }}/{{member}}',
    },
    '@heroicons/react/outline/?(((\\w*)?/?)*)': {
      transform: '@heroicons/react/outline/{{ matches.[1] }}/{{member}}',
    },

    lodash: {
      transform: 'lodash/{{member}}',
    },
  },
  transpilePackages: ['common'],
  // Don't let `next dev` write an AGENTS.md into web/.
  agentRules: false,
  experimental: {
    agentUpgrade: false,
    scrollRestoration: true,
    // Some pages load their data during the build. By default one failed
    // request there fails the whole deploy.
    staticGenerationRetryCount: 3,
  },
  images: {
    dangerouslyAllowSVG: true,
    remotePatterns: [
      { hostname: 'manifold.markets' },
      { hostname: 'dev.manifold.markets' },
      { hostname: 'oaidalleapiprodscus.blob.core.windows.net' },
      { hostname: 'lh3.googleusercontent.com' },
      { hostname: 'i.imgur.com' },
      { hostname: 'firebasestorage.googleapis.com' },
      { hostname: 'storage.googleapis.com' },
      { hostname: 'picsum.photos' },
      { hostname: '*.giphy.com' },
      // Sentinel Bio charity logo (common/charity.ts). next/image throws at
      // runtime on an unlisted hostname, so this is required for the legacy
      // /old-charity pages, which render every charity's photo.
      { hostname: 'sentinelbio.org' },
    ],
  },
  turbopack: {
    rules: {
      '*.svg': {
        loaders: ['@svgr/webpack'],
        as: '*.js',
      },
    },
  },
  webpack: (config) => {
    // Find and remove the default SVG rule
    const fileLoaderRule = config.module.rules.find(
      (rule) => rule.test instanceof RegExp && rule.test.test('.svg')
    )

    if (fileLoaderRule) {
      fileLoaderRule.exclude = /\.svg$/
    }

    // Add SVGR loader for SVG files
    config.module.rules.push({
      test: /\.svg$/,
      use: ['@svgr/webpack'],
    })

    return config
  },
  async headers() {
    return [
      {
        // Trophy badge art: cache for a day, then revalidate in the
        // background. Not immutable: regenerated art keeps its file name.
        source: '/trophy-badges/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=86400, stale-while-revalidate=604800',
          },
        ],
      },
    ]
  },
  async redirects() {
    return [
      {
        source: '/community-guidelines/prize-faq',
        destination: '/community-guidelines/prize-drawings-faq',
        permanent: true,
      },
      {
        source: '/community-guidelines/prize-rules',
        destination: '/community-guidelines/prize-drawings-rules',
        permanent: true,
      },
      {
        source: '/supporter',
        destination: '/membership',
        permanent: true,
      },
      {
        source: '/politics',
        destination: '/election',
        permanent: true,
      },
      {
        source: '/elections',
        destination: '/election',
        permanent: true,
      },

      {
        source: '/api',
        destination: API_DOCS_URL,
        permanent: false,
      },
      {
        source: '/api/v0',
        destination: API_DOCS_URL,
        permanent: false,
      },
      {
        source: '/analytics',
        destination: '/stats',
        permanent: true,
      },
      {
        source: '/labs',
        destination: '/lab',
        permanent: true,
      },
      {
        source: '/store',
        destination: '/shop',
        permanent: true,
      },
      // Aliases that should land on the jobs board (/jobs).
      ...[
        '/job-board',
        '/jobboard',
        '/jobs-board',
        '/jobsboard',
        '/career',
        '/careers',
      ].map((source) => ({
        source,
        destination: '/jobs',
        permanent: true,
      })),

      {
        source: '/versus',
        destination: '/VersusBot?tab=questions',
        permanent: false,
      },
      {
        source: '/privacy',
        destination: 'https://docs.manifold.markets/privacy-policy',
        permanent: true,
      },
      {
        source: '/terms',
        destination: 'https://docs.manifold.markets/terms',
        permanent: true,
      },
      {
        source: '/mana-only-terms',
        destination: 'https://docs.manifold.markets/terms',
        permanent: true,
      },
      {
        source: '/sweepstakes-rules',
        destination: 'https://docs.manifold.markets/sweepstakes-rules',
        permanent: true,
      },
      {
        source: '/data',
        destination: 'https://docs.manifold.markets/data',
        permanent: true,
      },
      {
        source: '/umami',
        destination:
          'https://analytics.umami.is/share/ARwUIC9GWLNyowjq/Manifold%20Markets',
        permanent: false,
      },
      {
        source: '/this-month',
        destination: '/browse?f=closing-month&s=most-popular',
        permanent: true,
      },
      {
        source: '/search',
        destination: '/browse',
        permanent: true,
      },
      {
        source: '/browse/for-you',
        destination: '/browse?fy=1&f=open',
        permanent: true,
      },
      {
        source: '/find',
        destination: '/browse',
        permanent: true,
      },
      {
        source: '/groups',
        destination: '/browse',
        permanent: true,
      },
      {
        source: '/group/:slug*',
        destination: '/topic/:slug*',
        permanent: true,
      },
      {
        source: '/browse/:slug+',
        destination: '/topic/:slug+',
        permanent: false,
      },
      {
        source: '/old-posts/:slug*',
        destination: '/post/:slug*',
        permanent: true,
      },
      {
        source: '/questions',
        destination: '/browse',
        permanent: true,
      },
      {
        source: '/dashboard/:slug',
        destination: '/news/:slug',
        permanent: true,
      },
      {
        source: '/sports/f1/f1',
        destination: '/sports/f1',
        permanent: true,
      },
      {
        source: '/sports/world-cup',
        destination: '/sports/world-cup-2026',
        permanent: false,
      },
      // The racing family's pages moved to /sports/motorsport (its key, the
      // API's, is still 'racing'). The query string carries over.
      {
        source: '/sports/racing',
        destination: '/sports/motorsport',
        permanent: true,
      },
      {
        source: '/sports/racing/:topic',
        destination: '/sports/motorsport/:topic',
        permanent: true,
      },
      // All sports is /sports. With an old ?sport= picker, the page drops
      // it instead: /sports/all has already said which.
      {
        source: '/sports/all',
        missing: [{ type: 'query', key: 'sport' }],
        destination: '/sports',
        permanent: true,
      },
      // Old football-data dashboard links: their league on Soccer.
      {
        source: '/sports/cl-2026',
        destination: '/sports/soccer?league=ucl',
        permanent: false,
      },
      {
        source: '/sports/pl-2526',
        destination: '/sports/soccer?league=epl',
        permanent: false,
      },
      // With the new sports navigation, Motorsports and Combat Sports are in
      // the Motorsport and MMA families, whose pages are theirs. Its flag is
      // read at build time, so a build with it off keeps their own pages.
      ...(process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED !== 'false'
        ? [
            {
              source: '/sports/motorsports',
              destination: '/sports/motorsport',
              permanent: false,
            },
            {
              source: '/sports/motorsports/:topic',
              destination: '/sports/motorsport/:topic',
              permanent: false,
            },
            {
              source: '/sports/combat-sports',
              destination: '/sports/mma',
              permanent: false,
            },
            {
              source: '/sports/combat-sports/:topic',
              destination: '/sports/mma/:topic',
              permanent: false,
            },
          ]
        : []),
      {
        source: '/home/:newsSlug*',
        has: [
          {
            type: 'query',
            key: 'tab',
            value: '(?<tab>.*)',
          },
        ],
        permanent: false,
        destination: '/news/:tab',
      },
      {
        source: '/news/:newsSlug*',
        has: [
          {
            type: 'query',
            key: 'tab',
            value: '(?<tab>.*)',
          },
        ],
        permanent: false,
        destination: '/news/:tab',
      },
      {
        source: '/:username/portfolio',
        destination: '/:username',
        permanent: false,
      },
      {
        source: '/browse',
        has: [
          {
            type: 'query',
            key: 'topic',
            // Using a named capture group to capture the value of 'topic'
            value: '(?<topic>.*)',
          },
        ],
        permanent: true,
        destination: '/browse/:topic', // Using the captured value here
      },
      // NOTE: add any external redirects at common/envs/constants.ts and update native apps.
    ]
  },
}

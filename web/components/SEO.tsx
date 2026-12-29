import { removeUndefinedProps } from 'common/util/object'
import { buildOgUrl } from 'common/util/og'
import Head from 'next/head'
import { usePathname } from 'next/navigation'

export function SEO<
  P extends Record<string, string | string[] | undefined>
>(props: {
  title: string
  description: string
  /**
   * The page's path, used as its canonical address. Defaults to the current
   * path without its query. Pass it when several paths show the same page, or
   * when the query is what tells pages apart.
   */
  url?: string
  ogProps?: { props: P; endpoint: string }
  image?: string
  /** Lets crawlers (Facebook, LinkedIn) render the image on first share */
  imageSize?: { width: number; height: number }
  imageAlt?: string
  shouldIgnore?: boolean
}) {
  const {
    title,
    description,
    image,
    imageSize,
    imageAlt,
    ogProps,
    shouldIgnore,
  } = props

  // Null while a dynamic route doesn't know its params yet
  const pathname = usePathname()
  const url = props.url ?? pathname

  const imageUrl =
    image ??
    (ogProps &&
      buildOgUrl(removeUndefinedProps(ogProps.props) as any, ogProps.endpoint))

  const absUrl = 'https://manifold.markets' + url

  return (
    <Head>
      <title>{`${title} | Manifold`}</title>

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
      {shouldIgnore && <meta name="robots" content="noindex, nofollow" />}

      {url && <link rel="canonical" href={absUrl} />}

      {url && <meta property="og:url" content={absUrl} key="url" />}

      {url && (
        <meta
          name="apple-itunes-app"
          content={'app-id=6444136749, app-argument=' + absUrl}
        />
      )}

      {imageUrl && (
        <>
          <meta property="og:image" content={imageUrl} key="image1" />
          {imageSize && (
            <meta
              property="og:image:width"
              content={String(imageSize.width)}
              key="image-width"
            />
          )}
          {imageSize && (
            <meta
              property="og:image:height"
              content={String(imageSize.height)}
              key="image-height"
            />
          )}
          {imageAlt && (
            <meta
              property="og:image:alt"
              name="twitter:image:alt"
              content={imageAlt}
              key="image-alt"
            />
          )}
          <meta name="twitter:card" content="summary_large_image" key="card" />
          <meta name="twitter:image" content={imageUrl} key="image2" />
        </>
      )}
    </Head>
  )
}

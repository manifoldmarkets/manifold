import clsx from 'clsx'
import { usePathname, ReadonlyURLSearchParams } from 'next/navigation'
import { useRouter } from 'next/router'

import { KeyboardEvent, ReactNode, useEffect, useRef } from 'react'
import { track } from 'web/lib/service/analytics'
import { Col } from './col'
import { Tooltip } from 'web/components/widgets/tooltip'
import { Row } from 'web/components/layout/row'
import { Carousel } from 'web/components/widgets/carousel'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { useDefinedSearchParams } from 'web/hooks/use-defined-search-params'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'

export type Tab = {
  title: string
  titleElement?: ReactNode
  content: ReactNode
  stackedTabIcon?: ReactNode
  inlineTabIcon?: ReactNode
  tooltip?: string
  prerender?: boolean
  className?: string
  queryString?: string
  // Other URL values that also select this tab, e.g. its name before a rename.
  queryAliases?: string[]
}

type TabProps = {
  tabs: Tab[]
  labelClassName?: string
  onClick?: (tabTitleOrQueryTitle: string, index: number) => void
  className?: string
  labelsParentClassName?: string
  trackingName?: string
  // Default is to lazy render tabs as they are selected. If true, it will render all tabs at once.
  renderAllTabs?: boolean
}

/** Arrow keys, Home and End move between tabs and select the one reached. */
export function onTabKeyDown(
  e: KeyboardEvent<HTMLElement>,
  activeIndex: number,
  count: number,
  activateTab: (index: number) => void,
  focusTab: (index: number) => void
) {
  if (
    e.key !== 'ArrowLeft' &&
    e.key !== 'ArrowRight' &&
    e.key !== 'Home' &&
    e.key !== 'End'
  )
    return

  e.preventDefault()
  const nextIndex =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
      ? count - 1
      : e.key === 'ArrowRight'
      ? (activeIndex + 1) % count
      : (activeIndex - 1 + count) % count

  activateTab(nextIndex)
  focusTab(nextIndex)
}

export function MinimalistTabs(props: TabProps & { activeIndex: number }) {
  const {
    tabs,
    activeIndex,
    labelClassName,
    onClick,
    className,
    renderAllTabs,
    trackingName,
  } = props

  const hasRenderedIndexRef = useRef(new Set<number>())
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  hasRenderedIndexRef.current.add(activeIndex)

  const focusTab = (index: number) => {
    requestAnimationFrame(() =>
      tabRefs.current[index]?.focus({ preventScroll: true })
    )
  }

  return (
    <>
      <Carousel
        role="tablist"
        className={clsx('border-ink-200 border-b pb-1', className)}
        aria-label="Tabs"
        revealActiveKey={String(activeIndex)}
      >
        {tabs.map((tab, i) => (
          <button
            type="button"
            key={tab.queryString ?? tab.title}
            ref={(el) => (tabRefs.current[i] = el)}
            role="tab"
            id={`minimal-tab-${i}`}
            aria-selected={activeIndex === i}
            aria-controls={`minimal-tabpanel-${i}`}
            tabIndex={activeIndex === i ? 0 : -1}
            onClick={() => {
              onClick?.(
                tab.queryString?.toLowerCase() ?? tab.title.toLowerCase(),
                i
              )
              if (trackingName) {
                track(trackingName, {
                  tab: tab.title,
                })
              }
            }}
            onKeyDown={(e) =>
              onTabKeyDown(
                e,
                activeIndex,
                tabs.length,
                (index) =>
                  onClick?.(
                    tabs[index].queryString?.toLowerCase() ??
                      tabs[index].title.toLowerCase(),
                    index
                  ),
                focusTab
              )
            }
            className={clsx(
              activeIndex === i
                ? 'text-primary-600'
                : 'text-ink-400 hover:text-ink-700',
              'cursor-pointer whitespace-nowrap text-lg ',
              labelClassName
            )}
          >
            <Tooltip text={tab.tooltip}>
              <Row className={'items-center'}>
                {tab.titleElement ?? tab.title}
              </Row>
            </Tooltip>
          </button>
        ))}
      </Carousel>
      {tabs
        .map((tab, i) => ({ tab, i }))
        .filter(
          ({ tab, i }) =>
            renderAllTabs || tab.prerender || hasRenderedIndexRef.current.has(i)
        )
        .map(({ tab, i }) => (
          <div
            role="tabpanel"
            id={`minimal-tabpanel-${i}`}
            aria-labelledby={`minimal-tab-${i}`}
            key={i}
            className={clsx(
              i === activeIndex ? 'contents' : 'hidden',
              tab.className
            )}
          >
            {tab.content}
          </div>
        ))}
    </>
  )
}

export function ControlledTabs(props: TabProps & { activeIndex: number }) {
  const {
    tabs,
    activeIndex,
    labelClassName,
    onClick,
    className,
    renderAllTabs,
    labelsParentClassName,
    trackingName,
  } = props

  const hasRenderedIndexRef = useRef(new Set<number>())
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  hasRenderedIndexRef.current.add(activeIndex)

  const focusTab = (index: number) => {
    requestAnimationFrame(() =>
      tabRefs.current[index]?.focus({ preventScroll: true })
    )
  }

  return (
    <>
      <Carousel
        role="tablist"
        className={clsx('border-ink-200 border-b', className)}
        labelsParentClassName={labelsParentClassName}
        aria-label="Tabs"
        revealActiveKey={String(activeIndex)}
      >
        {tabs.map((tab, i) => (
          <button
            type="button"
            key={tab.queryString ?? tab.title}
            ref={(el) => (tabRefs.current[i] = el)}
            role="tab"
            id={`controlled-tab-${i}`}
            aria-selected={activeIndex === i}
            aria-controls={`controlled-tabpanel-${i}`}
            tabIndex={activeIndex === i ? 0 : -1}
            onClick={() => {
              onClick?.(
                tab.queryString?.toLowerCase() ?? tab.title.toLowerCase(),
                i
              )

              if (trackingName) {
                track(trackingName, {
                  tab: tab.title,
                })
              }
            }}
            onKeyDown={(e) =>
              onTabKeyDown(
                e,
                activeIndex,
                tabs.length,
                (index) =>
                  onClick?.(
                    tabs[index].queryString?.toLowerCase() ??
                      tabs[index].title.toLowerCase(),
                    index
                  ),
                focusTab
              )
            }
            className={clsx(
              activeIndex === i
                ? 'border-primary-500 text-primary-600'
                : 'text-ink-500 hover:border-ink-300 hover:text-ink-700 border-transparent',
              'mr-4 inline-flex cursor-pointer flex-row gap-1 whitespace-nowrap border-b-2 px-1 py-3 text-sm font-medium ',
              labelClassName,
              'flex-shrink-0'
            )}
          >
            <Col
              className={clsx(
                tab.stackedTabIcon && activeIndex !== i && 'opacity-85'
              )}
            >
              <Tooltip text={tab.tooltip}>
                {tab.stackedTabIcon && (
                  <Row className="justify-center">{tab.stackedTabIcon}</Row>
                )}
                <Row className={'items-center'}>
                  {tab.titleElement ?? tab.title}
                  {tab.inlineTabIcon}
                </Row>
              </Tooltip>
            </Col>
          </button>
        ))}
      </Carousel>
      {tabs
        .map((tab, i) => ({ tab, i }))
        .filter(
          ({ tab, i }) =>
            renderAllTabs || tab.prerender || hasRenderedIndexRef.current.has(i)
        )
        .map(({ tab, i }) => (
          <div
            role="tabpanel"
            id={`controlled-tabpanel-${i}`}
            aria-labelledby={`controlled-tab-${i}`}
            key={i}
            className={clsx(
              i === activeIndex ? 'contents' : 'hidden',
              tab.className
            )}
          >
            {tab.content}
          </div>
        ))}
    </>
  )
}

export function UncontrolledTabs(props: TabProps & { defaultIndex?: number }) {
  const { defaultIndex, onClick, ...rest } = props
  const [activeIndex, setActiveIndex] = usePersistentInMemoryState(
    defaultIndex ?? 0,
    `tab-${props.trackingName}-${props.tabs[0]?.title}`
  )
  if ((defaultIndex ?? 0) > props.tabs.length - 1) {
    console.error('default index greater than tabs length')
  }
  return (
    <ControlledTabs
      {...rest}
      activeIndex={activeIndex}
      onClick={(titleOrQueryTitle, i) => {
        setActiveIndex(i)
        onClick?.(titleOrQueryTitle, i)
      }}
    />
  )
}

const isTabSelected = (
  params: ReadonlyURLSearchParams,
  queryParam: string,
  tab: Tab
) => {
  const selected = params.get(queryParam)
  if (typeof selected === 'string') {
    return (
      (tab.queryString?.toLowerCase() ?? tab.title.toLowerCase()) ===
        selected ||
      !!tab.queryAliases?.some((alias) => alias.toLowerCase() === selected)
    )
  } else {
    return false
  }
}

export function QueryUncontrolledTabs(
  props: TabProps & {
    defaultIndex?: number
    scrollToTop?: boolean
    minimalist?: boolean
    saveTabInLocalStorageKey?: string
    tabInUrlKey?: string
  }
) {
  const {
    tabs,
    minimalist,
    onClick,
    scrollToTop,
    saveTabInLocalStorageKey,
    tabInUrlKey = 'tab',
    ...rest
  } = props
  const router = useRouter()
  const pathName = usePathname()
  const { searchParams, createQueryString } = useDefinedSearchParams()
  const selectedIdx = tabs.findIndex((t) =>
    isTabSelected(searchParams, tabInUrlKey, t)
  )
  const [savedTabIndex, setSavedTabIndex] = usePersistentLocalState<
    number | undefined
  >(undefined, saveTabInLocalStorageKey ?? '')
  const defaultIndex =
    (saveTabInLocalStorageKey ? savedTabIndex : undefined) ??
    props.defaultIndex ??
    0
  const activeIndex = selectedIdx !== -1 ? selectedIdx : defaultIndex

  useEffect(() => {
    if (onClick) {
      onClick(
        tabs[activeIndex].queryString ?? tabs[activeIndex].title,
        activeIndex
      )
    }
    if (saveTabInLocalStorageKey) setSavedTabIndex(activeIndex)
  }, [activeIndex])
  if (minimalist) {
    return (
      <MinimalistTabs
        {...rest}
        tabs={tabs}
        activeIndex={activeIndex}
        onClick={(title) => {
          if (scrollToTop) window.scrollTo({ top: 0 })
          router.replace(
            pathName + '?' + createQueryString(tabInUrlKey, title),
            undefined,
            { shallow: true }
          )
        }}
      />
    )
  }
  return (
    <ControlledTabs
      {...rest}
      tabs={tabs}
      activeIndex={activeIndex}
      onClick={(title) => {
        if (scrollToTop) window.scrollTo({ top: 0 })
        router.replace(
          pathName + '?' + createQueryString(tabInUrlKey, title),
          undefined,
          { shallow: true }
        )
      }}
    />
  )
}

// legacy code that didn't know about any other kind of tabs imports this
export const Tabs = UncontrolledTabs

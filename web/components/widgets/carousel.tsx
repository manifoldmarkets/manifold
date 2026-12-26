import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { throttle } from 'lodash'
import {
  useState,
  useEffect,
  useCallback,
  forwardRef,
  Ref,
  ReactNode,
} from 'react'
import { Row } from '../layout/row'
import { VisibilityObserver } from 'web/components/widgets/visibility-observer'

type CarouselProps = {
  children: ReactNode
  loadMore?: () => void
  className?: string
  labelsParentClassName?: string
  fadeEdges?: boolean
  showArrowsOnHover?: boolean
  /** Reveal the current link or selected tab when it or the choices change. */
  revealActiveKey?: string
} & Omit<JSX.IntrinsicElements['div'], 'children' | 'className'>

export function Carousel(props: CarouselProps) {
  const {
    children,
    labelsParentClassName,
    loadMore,
    className,
    fadeEdges,
    showArrowsOnHover,
    revealActiveKey,
    ...rest
  } = props

  // Callback ref so attachment triggers a re-render — needed for atFront/atBack to measure on mount.
  const [el, setEl] = useState<HTMLDivElement | null>(null)
  const [isHovered, setIsHovered] = useState(false)

  const { scrollLeft, scrollRight, atFront, atBack, onScroll } = useCarousel(el)

  useEffect(onScroll, [children, onScroll])

  // How much of an end the arrow covers (w-10) when it's always there.
  const arrowWidth = fadeEdges || showArrowsOnHover ? 0 : 40

  useEffect(() => {
    if (!el || !revealActiveKey) return
    const reveal = () => {
      const selected = el.querySelector(
        '[aria-current="page"], [role="tab"][aria-selected="true"]'
      )
      if (!selected) return
      const chip = selected.getBoundingClientRect()
      const rail = el.getBoundingClientRect()
      const { scrollLeft, scrollWidth, clientWidth } = el
      const left = rail.left + (scrollLeft > 1 ? arrowWidth : 0)
      const right =
        rail.right -
        (scrollWidth - (clientWidth + scrollLeft) > 1 ? arrowWidth : 0)
      if (chip.left < left || chip.right > right)
        el.scrollBy({
          left: (chip.left + chip.right - rail.left - rail.right) / 2,
        })
    }
    // A count that arrives late widens its tab and moves the ones after it.
    const sizes = new ResizeObserver(reveal)
    const update = () => {
      Array.from(el.children).forEach((child) => sizes.observe(child))
      reveal()
    }
    update()
    const changes = new MutationObserver(update)
    changes.observe(el, { childList: true })
    // Once someone moves the row, leave it where they put it.
    const stop = () => {
      changes.disconnect()
      sizes.disconnect()
    }
    const rowAndArrows = el.parentElement?.parentElement
    rowAndArrows?.addEventListener('pointerdown', stop)
    rowAndArrows?.addEventListener('wheel', stop, { passive: true })
    return () => {
      stop()
      rowAndArrows?.removeEventListener('pointerdown', stop)
      rowAndArrows?.removeEventListener('wheel', stop)
    }
  }, [el, revealActiveKey, arrowWidth])

  const showArrows = showArrowsOnHover ? isHovered : !fadeEdges

  return (
    <div
      className={clsx('relative', className)}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      {...rest}
    >
      <div
        className={clsx(
          fadeEdges && {
            'before:from-canvas-0 before:pointer-events-none before:absolute before:left-0 before:top-0 before:z-10 before:h-full before:w-10 before:bg-gradient-to-r before:to-transparent':
              !atFront,
            'after:from-canvas-0 after:pointer-events-none after:absolute after:right-0 after:top-0 after:z-10 after:h-full after:w-10 after:bg-gradient-to-l after:to-transparent':
              !atBack,
          }
        )}
      >
        <Row
          className={clsx(
            'scrollbar-hide w-full snap-x overflow-x-auto scroll-smooth',
            labelsParentClassName ?? 'gap-4'
          )}
          ref={setEl}
          onScroll={onScroll}
        >
          {children}

          {loadMore && (
            <VisibilityObserver
              className="relative -left-96"
              onVisibilityUpdated={(visible) => visible && loadMore()}
            />
          )}
        </Row>
      </div>
      {showArrows && !atFront && (
        <button
          type="button"
          aria-label="Scroll left"
          className="hover:bg-ink-100/70 absolute bottom-0 left-0 top-0 z-10 flex w-10 cursor-pointer select-none items-center justify-center rounded-full transition-colors"
          onClick={scrollLeft}
        >
          <ChevronLeftIcon className="bg-primary-50 text-primary-800 h-7 w-7 rounded-full" />
        </button>
      )}
      {showArrows && !atBack && (
        <button
          type="button"
          aria-label="Scroll right"
          className="hover:bg-ink-100/70 absolute bottom-0 right-0 top-0 z-10 flex w-10 cursor-pointer select-none items-center justify-center rounded-full transition-colors"
          onClick={scrollRight}
        >
          <ChevronRightIcon className="bg-primary-50 text-primary-800 h-7 w-7 rounded-full" />
        </button>
      )}
    </div>
  )
}

export const ControlledCarousel = forwardRef(function (
  props: {
    children: ReactNode
    loadMore?: () => void
    className?: string
    labelsParentClassName?: string
    onScroll: () => void
    scrollLeft: () => void
    scrollRight: () => void
    atFront: boolean
    atBack: boolean
    fadeEdges?: boolean
  },
  current: Ref<HTMLDivElement>
) {
  const {
    children,
    labelsParentClassName,
    loadMore,
    className,
    onScroll,
    scrollLeft,
    scrollRight,
    atFront,
    atBack,
    fadeEdges,
  } = props

  return (
    <div className={clsx('relative', className)}>
      <div
        className={clsx(
          fadeEdges && {
            'before:from-canvas-50 before:absolute before:left-0 before:top-0 before:z-10 before:h-full before:w-8 before:bg-gradient-to-r before:to-transparent':
              !atFront,
            'after:from-canvas-50 after:absolute after:right-0 after:top-0 after:z-10 after:h-full after:w-8 after:bg-gradient-to-l after:to-transparent':
              !atBack,
          }
        )}
      >
        <Row
          className={clsx(
            'scrollbar-hide w-full snap-x overflow-x-auto scroll-smooth',
            labelsParentClassName ?? 'gap-4'
          )}
          ref={current}
          onScroll={onScroll}
        >
          {children}

          {loadMore && (
            <VisibilityObserver
              className="relative -left-96"
              onVisibilityUpdated={(visible) => visible && loadMore()}
            />
          )}
        </Row>
      </div>
      {!fadeEdges && !atFront && (
        <button
          type="button"
          aria-label="Scroll left"
          className="hover:bg-ink-100/70 group absolute bottom-0 left-0 top-0 z-10 flex w-10 cursor-pointer select-none items-center justify-center transition-colors"
          onClick={scrollLeft}
        >
          <ChevronLeftIcon className="bg-primary-50 text-primary-800 h-7 w-7 rounded-full transition-colors group-hover:bg-transparent" />
        </button>
      )}
      {!fadeEdges && !atBack && (
        <button
          type="button"
          aria-label="Scroll right"
          className="hover:bg-ink-100/70 group absolute bottom-0 right-0 top-0 z-10 flex w-10 cursor-pointer select-none items-center justify-center transition-colors"
          onClick={scrollRight}
        >
          <ChevronRightIcon className="bg-primary-50 text-primary-800 h-7 w-7 rounded-full transition-colors group-hover:bg-transparent" />
        </button>
      )}
    </div>
  )
})

export const useCarousel = (carouselRef: HTMLDivElement | null) => {
  const th = (f: () => any) => throttle(f, 500, { trailing: false })
  const scrollLeft = th(() => {
    carouselRef?.scrollBy({ left: -(carouselRef.clientWidth - 80) })
  })
  const scrollRight = th(() => {
    carouselRef?.scrollBy({ left: carouselRef.clientWidth - 80 })
  })

  const [atFront, setAtFront] = useState(true)
  const [atBack, setAtBack] = useState(true)
  const onScroll = useCallback(() => {
    if (carouselRef) {
      const { scrollLeft, clientWidth, scrollWidth } = carouselRef
      // Only allow for subpixel rounding: even a partially clipped pill
      // needs an arrow to reach the rest of its content.
      setAtFront(scrollLeft <= 1)
      setAtBack(scrollWidth - (clientWidth + scrollLeft) <= 1)
    }
  }, [carouselRef])

  useEffect(() => {
    if (!carouselRef) return
    onScroll()
    const observer = new ResizeObserver(onScroll)
    observer.observe(carouselRef)
    return () => observer.disconnect()
  }, [carouselRef, onScroll])
  return {
    scrollLeft,
    scrollRight,
    atFront,
    atBack,
    onScroll,
  }
}

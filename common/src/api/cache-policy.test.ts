import { API } from './schema'

// The cache in front of the API keeps an answer marked public under its URL
// alone, and gives it to whoever asks for that URL next, signed in or not.
const SAME_FOR_EVERY_VIEWER = ['get-market-props']

const dependsOnViewer = Object.entries(API).flatMap(([name, endpoint]) =>
  (endpoint.authed || 'preferAuth' in endpoint) &&
  'cache' in endpoint &&
  !SAME_FOR_EVERY_VIEWER.includes(name)
    ? [{ name, cache: endpoint.cache as string }]
    : []
)

test.each(dependsOnViewer)(
  '$name keeps its signed-in answers out of shared caches',
  ({ cache }) => {
    expect(cache).toMatch(/\b(private|no-store)\b/)
    expect(cache).not.toMatch(/\b(public|s-maxage)\b/)
  }
)

test('the browser keeps them for as long as before', () => {
  expect(API['get-daily-changed-metrics-and-contracts'].cache).toBe(
    'private, max-age=900, stale-while-revalidate=90'
  )
  expect(API['get-posts'].cache).toBe(
    'private, max-age=5, stale-while-revalidate=10'
  )
  expect(API['get-market-loan-max'].cache).toBe(
    'private, max-age=1, stale-while-revalidate=0'
  )
})

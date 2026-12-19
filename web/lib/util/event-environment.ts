export function getEventEnvironment(): 'production' | 'preview' | 'local' {
  const { hostname } = window.location
  if (['manifold.markets', 'www.manifold.markets'].includes(hostname))
    return 'production'
  return ['localhost', '127.0.0.1'].includes(hostname) ? 'local' : 'preview'
}

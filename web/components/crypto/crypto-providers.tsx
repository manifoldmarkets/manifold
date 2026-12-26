'use client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createContext,
  ReactNode,
  useContext,
  useEffect,
  useState,
} from 'react'
import { http, createConfig, WagmiProvider } from 'wagmi'
import { base, mainnet } from 'wagmi/chains'
import { injected, walletConnect } from 'wagmi/connectors'

// Context to track if crypto providers are ready
const CryptoReadyContext = createContext(false)

export function useCryptoReady() {
  return useContext(CryptoReadyContext)
}

// Wagmi config for wallet connections (used by prize page)
function createWagmiConfig() {
  return createConfig({
    chains: [base, mainnet],
    connectors: [
      injected(),
      walletConnect({
        projectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || '',
      }),
    ],
    transports: {
      [base.id]: http(),
      [mainnet.id]: http(),
    },
  })
}

// CryptoProviders - wagmi setup for pages that need wallet connection (e.g. prize)
export function CryptoProviders({ children }: { children: ReactNode }) {
  const [mounted, setMounted] = useState(false)

  const [wagmiConfig] = useState(() => {
    if (typeof window === 'undefined') return null
    return createWagmiConfig()
  })

  const [queryClient] = useState(() => new QueryClient())

  useEffect(() => {
    setMounted(true)
  }, [])

  if (!mounted || !wagmiConfig) {
    return (
      <CryptoReadyContext.Provider value={false}>
        {children}
      </CryptoReadyContext.Provider>
    )
  }

  return (
    <CryptoReadyContext.Provider value={true}>
      <WagmiProvider config={wagmiConfig}>
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      </WagmiProvider>
    </CryptoReadyContext.Provider>
  )
}

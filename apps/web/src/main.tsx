import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { ApiError } from './api.ts'
import { App } from './App.tsx'
import './style.css'

const client = new QueryClient({
  // Saved results never change. Mistakes such as 404 stay the same too, so only try again when the server had a problem.
  defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, refetchOnWindowFocus: false, retry: (count, error) => count < 1 && error instanceof ApiError && error.status >= 500 } },
})
createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode><QueryClientProvider client={client}><BrowserRouter><App /></BrowserRouter></QueryClientProvider></StrictMode>,
)

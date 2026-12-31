import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { Link, NavLink, Outlet, Route, Routes, useLocation, useParams } from 'react-router'
import { type Rehearsal, useApi } from './api.ts'
import { DatabasePage, FindingPage, IgnoredPage, NotFound, RehearsalsPage, RequestPage, RequestsPage, SummaryPage } from './pages.tsx'
import { Loading, Problem } from './parts.tsx'

/** Moves the keyboard and screen readers to the new page, as a normal page load would. */
function useNewPage() {
  const { pathname } = useLocation()
  const main = useRef<HTMLElement>(null)
  const first = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the page changes
  useEffect(() => {
    if (first.current) { first.current = false; return }
    window.scrollTo(0, 0)
    main.current?.focus({ preventScroll: true })
  }, [pathname])
  return main
}

export function App() {
  const main = useNewPage()
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top"><Link to="/" className="brand">Rehearse</Link></header>
      <main id="main" ref={main} tabIndex={-1}>
        <Routes>
          <Route index element={<RehearsalsPage />} />
          <Route path="rehearsals/:id" element={<RehearsalLayout />}>
            <Route index element={<SummaryPage />} />
            <Route path="findings/:finding" element={<FindingPage />} />
            <Route path="requests" element={<RequestsPage />} />
            <Route path="requests/:no" element={<RequestPage />} />
            <Route path="database" element={<DatabasePage />} />
            <Route path="ignored" element={<IgnoredPage />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </>
  )
}

function RehearsalLayout() {
  const { id } = useParams()
  const client = useQueryClient()
  const { data, error, refetch } = useApi<Rehearsal>(`/rehearsals/${id}`)
  const running = data?.status === 'running'
  useQuery({ queryKey: ['wait', id], enabled: running, refetchInterval: 3000, staleTime: 0, queryFn: async () => { await client.invalidateQueries({ queryKey: [`/rehearsals/${id}`] }); return Date.now() } })
  if (error) return <Problem error={error} retry={refetch} />
  if (!data) return <Loading what="the rehearsal" />
  if (data.status === 'failed') {
    return (
      <>
        <About rehearsal={data} />
        <h1>The rehearsal failed</h1>
        <p>It stopped before both versions could be compared, so it says nothing about your change. Fix the problem below, then run it again.</p>
        <section aria-labelledby="reason"><h2 id="reason">Reason</h2><pre className="box">{data.error}</pre></section>
      </>
    )
  }
  if (running) {
    return <><About rehearsal={data} /><h1>Not finished yet</h1><p role="status">This rehearsal is still running, or was interrupted. The page updates by itself when it is done.</p></>
  }
  return (
    <>
      <About rehearsal={data} />
      <nav aria-label="Report" className="tabs">
        <NavLink end to={`/rehearsals/${id}`}>Summary</NavLink>
        <NavLink to={`/rehearsals/${id}/requests`}>Requests</NavLink>
        <NavLink to={`/rehearsals/${id}/database`}>Database</NavLink>
        <NavLink to={`/rehearsals/${id}/ignored`}>Ignored</NavLink>
      </nav>
      <Outlet context={data} />
    </>
  )
}

const About = ({ rehearsal: r }: { rehearsal: Rehearsal }) => (
  <p className="about">Rehearsal {r.id}: <b className="old">{r.base}</b> against <b className="new">{r.candidate}</b>, with the recording {r.recording}</p>
)

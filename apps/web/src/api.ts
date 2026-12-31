import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query'
import type { FindingRow, Page, RehearsalRow, RequestRow, Results, Summary } from '@rehearse/results'

export type Finding = FindingRow
export type Cause = FindingRow['cause']
export type Request = RequestRow
export type RequestPage = NonNullable<ReturnType<Results['request']>> & { cause: Cause | null }
export type Difference = RequestPage['differences'][number]
export type Details = NonNullable<RequestPage['details']>
export type Step = Details['steps'][number]
export type Rehearsal = RehearsalRow & { summary: Summary | null; findingCount: number }
export type Ignored = ReturnType<Results['ignored']>[number]

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

async function get<T>(path: string, signal: AbortSignal): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, { signal })
  } catch (error) {
    if (signal.aborted) throw error
    throw new ApiError(0, 'Rehearse is not running any more. Start it again with "rehearse open", then try again.')
  }
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new ApiError(response.status, body?.error ?? `the answer had status ${response.status}`)
  return body as T
}

export type Filters = Record<string, string | number | boolean | undefined>
const withFilters = (path: string, filters: Filters) => {
  const query = new URLSearchParams(Object.entries(filters).flatMap(([k, v]) => (v === undefined || v === '' ? [] : [[k, String(v)]])))
  return query.size ? `${path}?${query}` : path
}

/** Keeps showing the old answer while a filter changes, so the page doesn't jump. */
export const useApi = <T>(path: string, filters: Filters = {}) => {
  const url = withFilters(path, filters)
  return useQuery({ queryKey: [url], queryFn: ({ signal }) => get<T>(url, signal), placeholderData: (previous, query) => (query?.queryKey[0]?.split('?')[0] === path ? keepPreviousData(previous) : undefined) })
}

const PAGE = 100
/** Loads only the pages that hold these rows, however long the list is. */
export function useRows<T>(path: string, filters: Filters, first: number, last: number) {
  const pages = Array.from({ length: Math.floor(last / PAGE) - Math.floor(first / PAGE) + 1 }, (_, i) => Math.floor(first / PAGE) + i)
  const loaded = useQueries({
    queries: pages.map(page => {
      const url = withFilters(path, { ...filters, limit: PAGE, offset: page * PAGE })
      return { queryKey: [url], queryFn: ({ signal }: { signal: AbortSignal }) => get<Page<T>>(url, signal) }
    }),
  })
  return {
    row: (index: number): T | undefined => loaded[Math.floor(index / PAGE) - (pages[0] as number)]?.data?.items[index % PAGE],
    error: loaded.find(q => q.error)?.error ?? null,
    retry: () => { for (const q of loaded) if (q.error) void q.refetch() },
  }
}

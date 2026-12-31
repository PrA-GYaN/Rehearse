/** Shows saved results in the browser, until the user stops it. */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createApi } from '@rehearse/api'
import { Results } from '@rehearse/results'

const web = path.resolve(import.meta.dirname, '../../../apps/web/dist')

function openBrowser(url: string) {
  const [command, ...args] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url]
  spawn(command as string, args, { stdio: 'ignore', detached: true }).once('error', () => {}).unref() // the address is printed anyway
}

export async function openReport(file: string, id: number | null, { port, browser }: { port: number; browser: boolean }): Promise<void> {
  if (!existsSync(path.join(web, 'index.html'))) throw new Error('the report pages are not built yet. Run `pnpm build` in the folder of Rehearse')
  const results = new Results(file, { readOnly: true })
  try {
    if (id !== null && !results.rehearsal(id)) throw new Error(`rehearsal ${id} was not found`)
    const api = createApi(results, web)
    await api.listen({ host: '127.0.0.1', port })
    const { port: used } = api.server.address() as { port: number }
    const url = `http://localhost:${used}/${id === null ? '' : `rehearsals/${id}`}`
    console.log(`The report is at ${url}\nPress Ctrl+C to stop.`)
    if (browser) openBrowser(url)
    await new Promise<void>(resolve => { for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, resolve) })
    await api.close()
  } finally {
    results.close()
  }
}

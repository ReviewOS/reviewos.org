import { expect, test } from 'bun:test'
import { watchPullRequest } from '../../resources/functions/live'

test('socket bursts trigger one trailing read and a stopped watcher ignores late responses', async () => {
  const originalFetch = globalThis.fetch
  const originalSocket = globalThis.WebSocket
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const reads: Array<(response: Response) => void> = []
  const signals: Array<AbortSignal | null | undefined> = []
  const seen: number[] = []
  const changes: string[] = []
  const socket = new EventTarget()
  const snapshot = (comments: number) => Response.json({ comments, reviews: 0, state: 'open', head: 'abc', watching: [], watchingExtra: 0, pollAfterMs: 20_000 })
  let closed = false
  let handle: ReturnType<typeof watchPullRequest> | undefined
  try {
    globalThis.fetch = ((url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve) => {
      expect(url).toBe('/api/repos/pulls/live')
      signals.push(init?.signal)
      reads.push(resolve)
    })) as typeof fetch
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://reviewos.test') })
    globalThis.WebSocket = class {
      addEventListener = socket.addEventListener.bind(socket)
      close() { closed = true }
    } as unknown as typeof WebSocket
    handle = watchPullRequest({
      owner: 'one', repository: 'two', number: 1,
      onState: state => seen.push(state.comments),
      onChange: summary => changes.push(summary),
    })
    socket.dispatchEvent(new Event('open'))
    for (let i = 0; i < 50; i++)
      socket.dispatchEvent(new Event('message'))
    expect(reads).toHaveLength(1)
    reads[0]!(snapshot(0))
    await Bun.sleep(0)
    expect(reads).toHaveLength(2)
    reads[1]!(snapshot(2))
    await Bun.sleep(0)
    expect(changes).toHaveLength(1)
    socket.dispatchEvent(new Event('message'))
    handle.stop()
    expect(signals[2]?.aborted).toBe(true)
    expect(closed).toBe(true)
    reads[2]!(snapshot(3))
    await Bun.sleep(0)
    expect(seen).toEqual([0, 2])
    expect(changes).toHaveLength(1)
  }
  finally {
    handle?.stop()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalSocket
    if (originalLocation)
      Object.defineProperty(globalThis, 'location', originalLocation)
    else
      Reflect.deleteProperty(globalThis, 'location')
  }
})

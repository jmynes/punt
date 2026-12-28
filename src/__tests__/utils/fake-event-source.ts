/**
 * Minimal EventSource stand-in for testing the SSE hooks.
 *
 * Install with `vi.stubGlobal('EventSource', FakeEventSource)`, render the hook,
 * then push server events through `FakeEventSource.latest().emit(...)`.
 */
export class FakeEventSource {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []

  readonly url: string
  readyState = FakeEventSource.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: ((event: { target: FakeEventSource }) => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }

  /** The most recently opened connection. */
  static latest(): FakeEventSource {
    const source = FakeEventSource.instances.at(-1)
    if (!source) throw new Error('No EventSource has been opened')
    return source
  }

  static reset() {
    FakeEventSource.instances = []
  }

  /** Deliver one server event (the JSON payload of a `data:` line). */
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  /** Simulate the connection failing (e.g. the server answered 401). */
  fail() {
    this.readyState = FakeEventSource.CLOSED
    this.onerror?.({ target: this })
  }

  close() {
    this.readyState = FakeEventSource.CLOSED
  }
}

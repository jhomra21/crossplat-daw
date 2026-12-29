// Closing a project must free it. Failures caught: stored-change listeners outliving the editor on a module-level target,
// and a disabled Convex query keeping every disposed reader alive (TanStack/query#12886).
import '~/test-support/offline-convex-client'
import '~/test-support/query-client-browser-mode'
import { expect, test } from 'bun:test'
import { createComponent, createEffect, createSignal, flush, untrack } from 'solid-js'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { convexApi, convexClient, useConvexQuery } from '~/lib/convex'
import { createFlushedRoot, mountElement } from '~/test-support/create-flushed-root'
import { useProjectPersistedState } from './useProjectPersistedState'

test('stored-change listeners are removed on a project switch and when the editor closes', () => {
  const listening = new Set<string>()

  const { dispose, switchProject } = createFlushedRoot((dispose) => {
    const [projectId, switchProject] = createSignal('first')
    useProjectPersistedState<number>({
      projectId,
      createInitial: () => 0,
      load: () => 0,
      loadAsync: async () => 0,
      subscribeToChanges: (id) => {
        listening.add(id)

        return () => listening.delete(id)
      },
      save: () => {},
    })

    return { dispose, switchProject }
  })

  expect([...listening]).toEqual(['first'])
  switchProject('second')
  flush()
  expect([...listening]).toEqual(['second'])
  dispose()
  expect([...listening]).toEqual([])
})

test('a Convex query follows its arguments between disabled and enabled', () => {
  const client = new QueryClient()
  client.setQueryData(['convex', 'samples', 'cloud'], [])

  const { dispose, open, read } = createFlushedRoot((dispose) => {
    const [projectId, open] = createSignal<string | null>(null)
    let read = () => ''
    mountElement(() => createComponent(QueryClientProvider, {
      client,
      get children() {
        const query = useConvexQuery(convexApi.samples.listByRoom, () => {
          const id = projectId()

          return id ? { projectId: id } : null
        }, () => ['samples', projectId()])

        read = () => `${query.status} ${query.data?.length}`

        return undefined
      },
    }))

    return { dispose, open, read: () => read() }
  })

  expect(read()).toBe('pending undefined')
  open('cloud')
  flush()
  expect(read()).toBe('success 0')
  open(null)
  flush()
  expect(read()).toBe('pending undefined')
  dispose()
})

test('a disabled Convex query still reads what is cached under its key, and later cache writes', () => {
  const client = new QueryClient()
  client.setQueryData(['convex', 'samples', 'cached'], ['row'])

  const { dispose, read } = createFlushedRoot((dispose) => {
    let read = () => ''
    mountElement(() => createComponent(QueryClientProvider, {
      client,
      get children() {
        const query = useConvexQuery(convexApi.samples.listByRoom, () => null, () => ['samples', 'cached'])
        read = () => `${query.status} ${query.data?.length}`

        return undefined
      },
    }))

    return { dispose, read: () => read() }
  })

  expect(read()).toBe('success 1')
  client.setQueryData(['convex', 'samples', 'cached'], ['row', 'row'])
  flush()
  expect(read()).toBe('success 2')
  dispose()
})

test('a disabled reader with nothing cached sees what another reader later puts under its key', async () => {
  const client = new QueryClient()

  const { dispose, read } = createFlushedRoot((dispose) => {
    let read = () => ''
    mountElement(() => createComponent(QueryClientProvider, {
      client,
      get children() {
        const query = useConvexQuery(convexApi.samples.listByRoom, () => null, () => ['samples', 'shared'])
        read = () => `${query.status} ${query.data?.length}`

        return undefined
      },
    }))

    return { dispose, read: () => read() }
  })

  expect(read()).toBe('pending undefined')
  client.setQueryData(['convex', 'samples', 'shared'], ['row'])
  await Bun.sleep(5)
  flush()
  expect(read()).toBe('success 1')
  dispose()
})

test('an enabled Convex query with nothing cached fetches and publishes to its readers', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { networkMode: 'always' } } })
  const descriptor = Object.getOwnPropertyDescriptor(convexClient, 'query')
  Object.defineProperty(convexClient, 'query', { configurable: true, value: async () => ['row'] })
  const seen: Array<number | undefined> = []

  const dispose = createFlushedRoot((dispose) => {
    mountElement(() => createComponent(QueryClientProvider, {
      client,
      get children() {
        const query = untrack(() => useConvexQuery(convexApi.samples.listByRoom, () => ({ projectId: 'cloud' }), () => ['samples', 'fetch']))
        createEffect(() => query.data, (rows) => { seen.push(rows?.length) })

        return null
      },
    }))

    return dispose
  })

  try {
    await Bun.sleep(20)
    flush()
    expect(seen.at(-1)).toBe(1)
  } finally {
    dispose()

    if (descriptor) Object.defineProperty(convexClient, 'query', descriptor)
    else Reflect.deleteProperty(convexClient, 'query')
  }
})

test('a disabled Convex query does not keep closed editors alive', async () => {
  const client = new QueryClient()
  const editors = 50

  // A helper so no test-scope variable holds an editor.
  const openAndClose = () => {
    const editor = { projectId: 'local', status: '' }
    createFlushedRoot((dispose) => {
      mountElement(() => createComponent(QueryClientProvider, {
        client,
        get children() {
          const query = useConvexQuery(convexApi.samples.listByRoom, () => editor.projectId === 'local' ? null : { projectId: editor.projectId }, () => ['samples', editor.projectId])
          editor.status = `${query.status} ${query.isPending} ${query.data}`

          return undefined
        },
      }))

      return dispose
    })()
    expect(editor.status).toBe('pending true undefined')

    return new WeakRef(editor)
  }

  const closed = Array.from({ length: editors }, openAndClose)
  flush()

  for (let pass = 0; pass < 5; pass += 1) {
    await Bun.sleep(5)
    Bun.gc(true)
  }

  // The collector is conservative about the stack, so some linger (10 of 50 seen on GitHub). The leak keeps all of them.
  expect(closed.filter((editor) => editor.deref() !== undefined).length).toBeLessThan(editors / 2)
})

test('the query cache does not keep a closed cloud editor alive', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { networkMode: 'always' } } })
  const descriptor = Object.getOwnPropertyDescriptor(convexClient, 'query')
  Object.defineProperty(convexClient, 'query', { configurable: true, value: async () => ['row'] })
  const editors = 50
  let opened = 0

  // A helper so no test-scope variable holds an editor.
  const openAndClose = async () => {
    const editor = { projectId: `cloud-${opened += 1}` }

    const dispose = createFlushedRoot((dispose) => {
      mountElement(() => createComponent(QueryClientProvider, {
        client,
        get children() {
          useConvexQuery(convexApi.samples.listByRoom, () => ({ projectId: editor.projectId }), () => ['samples', editor.projectId])

          return undefined
        },
      }))

      return dispose
    })

    await Bun.sleep(1)
    flush()
    dispose()

    return new WeakRef(editor)
  }

  try {
    const closed: Array<WeakRef<object>> = []

    for (let index = 0; index < editors; index += 1) closed.push(await openAndClose())
    flush()

    for (let pass = 0; pass < 5; pass += 1) {
      await Bun.sleep(5)
      Bun.gc(true)
    }

    // The cache still holds the queries, so only what their options close over can keep an editor.
    expect(client.getQueryCache().getAll().length).toBe(editors)
    expect(closed.filter((editor) => editor.deref() !== undefined).length).toBeLessThan(editors / 2)
  } finally {
    client.clear()

    if (descriptor) Object.defineProperty(convexClient, 'query', descriptor)
    else Reflect.deleteProperty(convexClient, 'query')
  }
})

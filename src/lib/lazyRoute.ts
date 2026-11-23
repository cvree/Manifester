import { lazy, type ComponentType } from 'react'

/**
 * A screen whose code is fetched on its own, and can be fetched early.
 *
 * Splitting the screens most visits never open — the introduction, About,
 * the Library, a shared link — out of the first download keeps the app's first
 * paint light on a phone. The cost of splitting is a moment of nothing on the
 * first visit to each one, and that is what `preload` is for: the shell warms
 * every screen while the device is idle, so by the time a tab is pressed the
 * module is already here.
 *
 * Once it has arrived, the factory hands React a thenable that resolves on the
 * spot instead of a promise. A promise's callbacks always wait for a later
 * microtask, so even a module that is already loaded would suspend the route
 * for one frame — enough to drop the screen's entrance animation and flash the
 * fallback. A synchronous thenable lets `lazy` render it immediately.
 */
export function lazyRoute<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
) {
  let loaded: { default: T } | undefined
  let pending: Promise<{ default: T }> | undefined

  const preload = () => {
    if (!pending) {
      pending = load().then(
        (module) => (loaded = module),
        (error: unknown) => {
          // Let the next attempt try again rather than remembering a failure
          // from a moment the network happened to drop.
          pending = undefined
          throw error
        },
      )
    }
    return pending
  }

  const Component = lazy(() => {
    if (loaded) {
      const module = loaded
      return {
        then(resolve: (value: { default: T }) => void) {
          resolve(module)
        },
      } as unknown as Promise<{ default: T }>
    }
    return preload()
  })

  return Object.assign(Component, { preload })
}

/** Run `task` once the page has nothing better to do. */
export function whenIdle(task: () => void, timeout = 3000): void {
  if (typeof window === 'undefined') return
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(task, { timeout })
  } else {
    setTimeout(task, 1200)
  }
}

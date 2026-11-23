import { describe, expect, it, vi } from 'vitest'
import { lazyRoute } from './lazyRoute'

const Screen = () => null

describe('lazyRoute', () => {
  it('fetches a screen once, however many times it is warmed', async () => {
    const load = vi.fn(() => Promise.resolve({ default: Screen }))
    const route = lazyRoute(load)

    expect(load).not.toHaveBeenCalled()
    await Promise.all([route.preload(), route.preload()])
    await route.preload()

    expect(load).toHaveBeenCalledTimes(1)
  })

  it('tries again after a failed fetch instead of remembering the failure', async () => {
    const load = vi
      .fn<() => Promise<{ default: typeof Screen }>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ default: Screen })
    const route = lazyRoute(load)

    await expect(route.preload()).rejects.toThrow('offline')
    await expect(route.preload()).resolves.toEqual({ default: Screen })
    expect(load).toHaveBeenCalledTimes(2)
  })
})

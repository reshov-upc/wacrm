import { afterEach, describe, expect, it, vi } from 'vitest'
import { TtlCache } from './ttl-cache'

describe('TtlCache', () => {
  afterEach(() => vi.useRealTimers())

  it('forgets an entry once its time is up', () => {
    vi.useFakeTimers()
    const cache = new TtlCache<string>(1000)
    cache.set('a', 'x')
    vi.advanceTimersByTime(999)
    expect(cache.get('a')).toBe('x')
    vi.advanceTimersByTime(1)
    expect(cache.get('a')).toBeUndefined()
  })

  it('shares one running load between callers and caches its result', async () => {
    const cache = new TtlCache<number>(60_000)
    const load = vi.fn(async () => 7)
    const [a, b] = await Promise.all([cache.getOrLoad('k', load), cache.getOrLoad('k', load)])
    expect([a, b]).toEqual([7, 7])
    expect(await cache.getOrLoad('k', load)).toBe(7)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('does not cache a failed load', async () => {
    const cache = new TtlCache<number>(60_000)
    await expect(cache.getOrLoad('k', async () => Promise.reject(new Error('down')))).rejects.toThrow('down')
    expect(await cache.getOrLoad('k', async () => 3)).toBe(3)
  })

  it('drops the oldest entry when full', () => {
    const cache = new TtlCache<number>(60_000, 2)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('c', 3)
    expect(cache.get('a')).toBeUndefined()
    expect(cache.get('c')).toBe(3)
  })
})

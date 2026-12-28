import { describe, expect, it } from 'vitest'
import { isCleanupRun } from '../worker/lib/cleanup'

describe('horario de la limpieza de residuos', () => {
  it('corre una sola vez de las 144 corridas diarias del cron', () => {
    const start = Date.UTC(2026, 11, 27)
    const runs = Array.from({ length: 144 }, (_, i) => start + i * 10 * 60_000).filter(isCleanupRun)
    expect(runs.map((t) => new Date(t).toISOString())).toEqual(['2026-12-27T09:30:00.000Z'])
  })
})

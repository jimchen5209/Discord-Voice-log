import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { type ILogObj, Logger } from 'tslog'
import type { IServerConfig } from '../src/Db/ServerConfig'

export function silentLogger(): Logger<ILogObj> {
  return new Logger<ILogObj>({ type: 'hidden' })
}

export function makeTempDir(prefix = 'dvl-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

export async function withTempDir<T>(fn: (dir: string) => Promise<T> | T, prefix = 'dvl-test-'): Promise<T> {
  const dir = makeTempDir(prefix)
  try {
    return await fn(dir)
  } finally {
    removeTempDir(dir)
  }
}

export async function withCwd<T>(dir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.cwd()
  process.chdir(dir)
  try {
    return await fn()
  } finally {
    process.chdir(prev)
  }
}

export function stubFetch(handler: typeof fetch): () => void {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return () => {
    globalThis.fetch = original
  }
}

export function mockSleep(t: TestContext): number[] {
  // Use the raw CJS module object (not __importStar copy) so compiled CJS imports see the mock
  const timersPromises = require('node:timers/promises') as typeof import('node:timers/promises')
  const waits: number[] = []
  t.mock.method(timersPromises, 'setTimeout', (async (ms = 0, value?: unknown, options?: { signal?: AbortSignal }) => {
    waits.push(ms)
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    }
    return value
  }) as typeof timersPromises.setTimeout)
  return waits
}

export function makeOggPage(segments: Buffer[], continued = false): Buffer {
  const lacing: number[] = []
  for (const seg of segments) {
    let remaining = seg.length
    while (remaining >= 255) {
      lacing.push(255)
      remaining -= 255
    }
    lacing.push(remaining)
  }
  const header = Buffer.alloc(27 + lacing.length)
  header.write('OggS', 0, 'ascii')
  header[5] = continued ? 1 : 0
  header[26] = lacing.length
  lacing.forEach((value, idx) => {
    header[27 + idx] = value
  })
  return Buffer.concat([header, ...segments])
}

export function makeServerConfig(guildId: string, overrides: Partial<IServerConfig> = {}): IServerConfig {
  return {
    serverID: guildId,
    channelID: 'log-ch',
    lang: 'en_US',
    voiceMessageTTS: {
      enabled: false,
      messageLang: 'en_US',
      provider: 'google-translate',
      voiceLang: 'en',
      voiceName: ''
    },
    voiceFallback: {
      enabled: false,
      messageLang: '',
      provider: '',
      voiceLang: '',
      voiceName: ''
    },
    ...overrides
  }
}

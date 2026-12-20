import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { Audio, type TTSResult } from '../../src/Audio/Audio'
import type { AudioAsset } from '../../src/Audio/AudioAsset'
import { AudioCache, RECENT_USE_MS } from '../../src/Audio/AudioCache'
import { fetchWithRetry } from '../../src/Audio/FetchWithRetry'
import type { PlaybackQueue } from '../../src/Audio/PlaybackQueue'
import { GoogleCloudTTS } from '../../src/Audio/Providers/GoogleCloudTTS'
import { GoogleTranslateTTS } from '../../src/Audio/Providers/GoogleTranslateTTS'
import { saveXaiTokens, XAI_TOKEN_FILE, xaiAccessToken, xaiEndpoints } from '../../src/Audio/Providers/XaiOAuth'
import { XaiTTS } from '../../src/Audio/Providers/XaiTTS'
import type { SynthesisResult, TTSProvider } from '../../src/Audio/TTSProvider'
import { DISCORD_SCOPE } from '../../src/Discord/Mapping'
import type { MemberView } from '../../src/Platform/Views'
import type { PluginManager } from '../../src/Plugin/Core'
import { mockSleep, silentLogger, stubFetch, withCwd, withTempDir } from '../helpers'

function fakeProvider(overrides: Partial<TTSProvider> & { synthesizeImpl?: TTSProvider['synthesize'] } = {}): TTSProvider {
  return {
    id: overrides.id ?? 'fake',
    format: overrides.format ?? 'pcm',
    usesVoice: overrides.usesVoice ?? true,
    unavailableReason: overrides.unavailableReason ?? (() => undefined),
    cacheSalt: overrides.cacheSalt,
    synthesize: overrides.synthesizeImpl ?? (async () => ({ ok: true, audio: new Uint8Array([1, 2, 3, 4]) }))
  }
}

function fakeQueue() {
  const enqueued: AudioAsset[] = []
  const queue = {
    enqueue(asset: AudioAsset) {
      enqueued.push(asset)
    }
  } as unknown as PlaybackQueue
  return { queue, enqueued }
}

function fakePluginManager(overwrites: PluginManager['voiceOverwrites'] = []): PluginManager {
  return { voiceOverwrites: overwrites } as unknown as PluginManager
}

describe('FetchWithRetry', () => {
  let restoreFetch: (() => void) | undefined

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  it('retries 429 and 5xx honoring Retry-After and stops on non-retryable 4xx', async (t) => {
    const waits = mockSleep(t)
    let attempts = 0
    restoreFetch = stubFetch(async () => {
      attempts++
      if (attempts === 1) return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } })
      if (attempts === 2) return new Response('server error', { status: 503 })
      return new Response('ok', { status: 200 })
    })

    const res = await fetchWithRetry('https://example.invalid/tts', { signal: new AbortController().signal })
    assert.equal(res.status, 200)
    assert.equal(attempts, 3)
    assert.deepEqual(waits, [2000, 1000])

    // Non-retryable 400 returns immediately without retry
    attempts = 0
    restoreFetch()
    restoreFetch = stubFetch(async () => {
      attempts++
      return new Response('bad request', { status: 400 })
    })
    const bad = await fetchWithRetry('https://example.invalid/tts', { signal: new AbortController().signal })
    assert.equal(bad.status, 400)
    assert.equal(attempts, 1)
  })

  it('returns last retryable response after max attempts, retries network errors with backoff, and respects abort', async (t) => {
    const waits = mockSleep(t)
    let attempts = 0
    restoreFetch = stubFetch(async () => {
      attempts++
      return new Response('still busy', { status: 502 })
    })
    const res = await fetchWithRetry('https://example.invalid/tts', { signal: new AbortController().signal })
    assert.equal(res.status, 502)
    assert.equal(attempts, 3)
    assert.deepEqual(waits, [500, 1000])

    // HTTP-date Retry-After in the past resolves to 0 ms wait
    waits.length = 0
    attempts = 0
    restoreFetch()
    restoreFetch = stubFetch(async () => {
      attempts++
      if (attempts === 1) return new Response('retry date', { status: 429, headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } })
      return new Response('recovered', { status: 200 })
    })
    const dateRes = await fetchWithRetry('https://example.invalid/tts', { signal: new AbortController().signal })
    assert.equal(dateRes.status, 200)
    assert.equal(attempts, 2)
    assert.deepEqual(waits, [0])

    // Persistent network error retries 3 times and rethrows the original error
    waits.length = 0
    attempts = 0
    restoreFetch()
    restoreFetch = stubFetch(async () => {
      attempts++
      throw new TypeError('network down')
    })
    await assert.rejects(() => fetchWithRetry('https://example.invalid/tts', { signal: new AbortController().signal }), {
      name: 'TypeError',
      message: 'network down'
    })
    assert.equal(attempts, 3)
    assert.deepEqual(waits, [500, 1000])

    // Aborted signal stops retry wait immediately on attempt 1
    const ac = new AbortController()
    attempts = 0
    restoreFetch()
    restoreFetch = stubFetch(async () => {
      attempts++
      ac.abort(new Error('aborted during backoff'))
      throw new TypeError('network down')
    })
    await assert.rejects(() => fetchWithRetry('https://example.invalid/tts', { signal: ac.signal }), /aborted during backoff/)
    assert.equal(attempts, 1)
  })
})

describe('TTS Providers & Secret Redaction', () => {
  let restoreFetch: (() => void) | undefined

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  it('GoogleCloudTTS returns structured SynthesisResult and redacts API key from errors', async (t) => {
    mockSleep(t)
    const secret = 'AIzaSySecretKey12345'
    let key = ''
    const provider = new GoogleCloudTTS(() => key, silentLogger())
    assert.match(provider.unavailableReason() ?? '', /apiKey/)
    key = secret
    assert.equal(provider.unavailableReason(), undefined)

    // Success base64 decode
    const expected = Buffer.from('ogg-opus-bytes')
    restoreFetch = stubFetch(async () => new Response(JSON.stringify({ audioContent: expected.toString('base64') }), { status: 200 }))
    const ok = await provider.synthesize('hello', 'en-US', 'en-US-Wavenet-D', new AbortController().signal)
    assert.equal(ok.ok, true)
    if (ok.ok) assert.deepEqual(Buffer.from(ok.audio), expected)

    // Missing audioContent
    restoreFetch()
    restoreFetch = stubFetch(async () => new Response(JSON.stringify({}), { status: 200 }))
    const empty = await provider.synthesize('hello', 'en-US', 'v', new AbortController().signal)
    assert.equal(empty.ok, false)
    assert.match(empty.error, /Unable to get audio content/)

    // HTTP error redacts key
    restoreFetch()
    restoreFetch = stubFetch(
      async () =>
        new Response(JSON.stringify({ error: { code: 403, message: `API key ${secret} not valid` } }), {
          status: 403
        })
    )
    const errRes = await provider.synthesize('hello', 'en-US', 'v', new AbortController().signal)
    assert.equal(errRes.ok, false)
    assert.equal(errRes.error.includes(secret), false)
    assert.match(errRes.error, /<redacted>/)

    // Network error exhausts retries and redacts key from the thrown message
    restoreFetch()
    restoreFetch = stubFetch(async () => {
      throw new Error(`connect failed with key=${secret}`)
    })
    const netErr = await provider.synthesize('hello', 'en-US', 'v', new AbortController().signal)
    assert.equal(netErr.ok, false)
    assert.equal(netErr.error.includes(secret), false)
    assert.match(netErr.error, /connect failed with key=<redacted>/)
  })

  it('GoogleTranslateTTS encodes query params and returns typed failures on HTTP and network errors', async (t) => {
    mockSleep(t)
    const provider = new GoogleTranslateTTS(silentLogger())
    try {
      assert.equal(provider.unavailableReason(), undefined)

      let requestedUrl = ''
      restoreFetch = stubFetch(async (url) => {
        requestedUrl = String(url)
        return new Response('forbidden', { status: 403 })
      })
      const httpErr = await provider.synthesize('A&B #1?ok', 'en', 'ignored', new AbortController().signal)
      assert.equal(httpErr.ok, false)
      assert.match(httpErr.error, /403/)
      const parsed = new URL(requestedUrl)
      assert.equal(parsed.searchParams.get('q'), 'A&B #1?ok')
      assert.equal(parsed.searchParams.get('tl'), 'en')

      restoreFetch()
      restoreFetch = stubFetch(async () => {
        throw new Error('socket hang up')
      })
      const netErr = await provider.synthesize('hi', 'en', '', new AbortController().signal)
      assert.equal(netErr.ok, false)
      assert.match(netErr.error, /request failed: socket hang up/)

      // Exercise decode + linear interpolation to 48kHz stereo s16le and verify reset() runs in finally on success & error
      const realDecoder = (provider as unknown as { mp3Decoder?: { ready: Promise<void>; free: () => Promise<void> } }).mp3Decoder
      let resetCalls = 0
      let shouldThrow = false
      let decodedSamples = new Float32Array([0.5, -0.5])
      ;(provider as unknown as { mp3Decoder: unknown }).mp3Decoder = {
        ready: Promise.resolve(),
        decode: async () => {
          if (shouldThrow) throw new Error('corrupt mp3')
          return { channelData: [decodedSamples], sampleRate: 24000 }
        },
        reset: async () => {
          resetCalls++
        }
      }
      try {
        restoreFetch()
        restoreFetch = stubFetch(async () => new Response(new Uint8Array([0xff, 0xfb]), { status: 200 }))
        const ok = await provider.synthesize('hello', 'en', '', new AbortController().signal)
        assert.equal(ok.ok, true)
        assert.equal(resetCalls, 1)
        if (ok.ok) {
          const pcm = new Int16Array(ok.audio.buffer, ok.audio.byteOffset, ok.audio.byteLength / 2)
          const i0 = 0.5 * 0x7fff
          const i1 = -0.5 * 0x8000
          const mid0 = Math.round((0 + i0) / 2)
          const end0 = Math.round(i0)
          const mid1 = Math.round((i0 + i1) / 2) || 0
          const end1 = Math.round(i1)
          assert.deepEqual([...pcm], [mid0, mid0, end0, end0, mid1, mid1, end1, end1])
        }

        // Empty decoded channelData yields 0-byte audio (rejected downstream by AudioCache)
        decodedSamples = new Float32Array(0)
        const emptyAudio = await provider.synthesize('empty', 'en', '', new AbortController().signal)
        assert.equal(emptyAudio.ok, true)
        if (emptyAudio.ok) assert.equal(emptyAudio.audio.byteLength, 0)
        assert.equal(resetCalls, 2)

        // Decode error still triggers reset() in finally and returns structured failure
        shouldThrow = true
        const decodeFail = await provider.synthesize('bad', 'en', '', new AbortController().signal)
        assert.equal(decodeFail.ok, false)
        assert.match(decodeFail.error, /corrupt mp3/)
        assert.equal(resetCalls, 3)
      } finally {
        ;(provider as unknown as { mp3Decoder: unknown }).mp3Decoder = realDecoder
      }
    } finally {
      // Release the MPEGDecoderWebWorker so the Node process can exit cleanly
      const decoder = (provider as unknown as { mp3Decoder?: { ready: Promise<void>; free: () => Promise<void> } }).mp3Decoder
      if (decoder) {
        await decoder.ready
        await decoder.free()
      }
    }
  })

  it('XaiTTS converts mono PCM to stereo, rejects invalid payloads, and redacts API keys & OAuth tokens', async () => {
    const apiSecret = 'xai-api-secret-999'
    const provider = new XaiTTS(() => apiSecret, silentLogger())

    // Success: 2 mono uint16 samples -> 4 stereo uint16 samples (8 bytes)
    const mono = new Uint16Array([0x1234, 0xabcd])
    restoreFetch = stubFetch(
      async () =>
        new Response(new Uint8Array(mono.buffer), {
          status: 200,
          headers: { 'content-type': 'audio/pcm' }
        })
    )
    const ok = await provider.synthesize('hello', 'en', 'eve', new AbortController().signal)
    assert.equal(ok.ok, true)
    if (ok.ok) {
      const stereo = new Uint16Array(ok.audio.buffer, ok.audio.byteOffset, ok.audio.byteLength / 2)
      assert.deepEqual([...stereo], [0x1234, 0x1234, 0xabcd, 0xabcd])
    }

    // 200 JSON body rejected
    restoreFetch()
    restoreFetch = stubFetch(
      async () =>
        new Response('{"error":"oops"}', {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    )
    const jsonRes = await provider.synthesize('hello', 'en', 'eve', new AbortController().signal)
    assert.equal(jsonRes.ok, false)
    assert.match(jsonRes.error, /no usable pcm/)

    // Odd-length PCM rejected
    restoreFetch()
    restoreFetch = stubFetch(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'audio/pcm' }
        })
    )
    const oddRes = await provider.synthesize('hello', 'en', 'eve', new AbortController().signal)
    assert.equal(oddRes.ok, false)
    assert.match(oddRes.error, /odd-length/)

    // API key redaction in HTTP error
    restoreFetch()
    restoreFetch = stubFetch(async () => new Response(`invalid bearer ${apiSecret}`, { status: 401 }))
    const httpErr = await provider.synthesize('hello', 'en', 'eve', new AbortController().signal)
    assert.equal(httpErr.ok, false)
    assert.equal(httpErr.error.includes(apiSecret), false)
    assert.match(httpErr.error, /<redacted>/)

    // OAuth token flow + bearer redaction + auth failure scrubbing in temp cwd
    await withTempDir((tempDir) =>
      withCwd(tempDir, async () => {
        const oauthProvider = new XaiTTS(() => '', silentLogger())
        // Missing token file -> unavailableReason set & auth failure hides local paths
        assert.match(oauthProvider.unavailableReason() ?? '', /xai:login/)
        const authFail = await oauthProvider.synthesize('hello', 'en', 'eve', new AbortController().signal)
        assert.deepEqual(authFail, { ok: false, error: 'xAI TTS authentication failed' })

        // Save valid non-expiring OAuth token
        const oauthSecret = 'oauth-bearer-token-secret'
        await saveXaiTokens({
          // biome-ignore lint/style/useNamingConvention: OAuth response field
          access_token: oauthSecret,
          // biome-ignore lint/style/useNamingConvention: OAuth response field
          refresh_token: 'refresh-1',
          // biome-ignore lint/style/useNamingConvention: OAuth response field
          expires_in: 3600
        })
        assert.equal(oauthProvider.unavailableReason(), undefined)

        restoreFetch?.()
        restoreFetch = stubFetch(async () => new Response(`denied token ${oauthSecret}`, { status: 403 }))
        const oauthErr = await oauthProvider.synthesize('hello', 'en', 'eve', new AbortController().signal)
        assert.equal(oauthErr.ok, false)
        assert.equal(oauthErr.error.includes(oauthSecret), false)
        assert.match(oauthErr.error, /<redacted>/)
      })
    )
  })

  it('XaiOAuth discovers endpoints, refreshes expiring tokens, preserves refresh_token, and clears stale locks', async () => {
    await withTempDir((tempDir) =>
      withCwd(tempDir, async () => {
        restoreFetch = stubFetch(async (url) => {
          if (String(url).includes('openid-configuration')) {
            return new Response(
              JSON.stringify({
                // biome-ignore lint/style/useNamingConvention: OIDC discovery field
                device_authorization_endpoint: 'https://auth.x.ai/device',
                // biome-ignore lint/style/useNamingConvention: OIDC discovery field
                token_endpoint: 'https://auth.x.ai/token'
              }),
              { status: 200 }
            )
          }
          return new Response(
            JSON.stringify({
              // biome-ignore lint/style/useNamingConvention: OAuth response field
              access_token: 'fresh-access-token',
              // biome-ignore lint/style/useNamingConvention: OAuth response field
              expires_in: 7200
            }),
            { status: 200 }
          )
        })

        const endpoints = await xaiEndpoints()
        assert.equal(endpoints.deviceEndpoint, 'https://auth.x.ai/device')
        assert.equal(endpoints.tokenEndpoint, 'https://auth.x.ai/token')

        // Save an already-expiring token and place a stale lock file (>60s old)
        await saveXaiTokens({
          // biome-ignore lint/style/useNamingConvention: OAuth response field
          access_token: 'old-access',
          // biome-ignore lint/style/useNamingConvention: OAuth response field
          refresh_token: 'kept-refresh',
          // biome-ignore lint/style/useNamingConvention: OAuth response field
          expires_in: 60
        })
        const lockPath = `${XAI_TOKEN_FILE}.lock`
        writeFileSync(lockPath, 'stale')
        const staleDate = new Date(Date.now() - 120_000)
        utimesSync(lockPath, staleDate, staleDate)

        const refreshed = await xaiAccessToken()
        assert.equal(refreshed, 'fresh-access-token')
        assert.equal(existsSync(lockPath), false)
        const saved = JSON.parse(readFileSync(XAI_TOKEN_FILE, 'utf-8')) as { accessToken: string; refreshToken: string }
        assert.equal(saved.accessToken, 'fresh-access-token')
        assert.equal(saved.refreshToken, 'kept-refresh')
        // Cached non-expiring token is returned without another fetch
        restoreFetch()
        restoreFetch = stubFetch(async () => {
          throw new Error('should not fetch when token is fresh')
        })
        assert.equal(await xaiAccessToken(), 'fresh-access-token')
      })
    )
  })
})

describe('AudioCache & Audio lazy fallback', () => {
  it('disk cache hit does not reset prior failure state while live synthesis does', async () => {
    await withTempDir(async (tempDir) => {
      const cache = new AudioCache({ dir: tempDir, logger: silentLogger() })
      let fail = false
      const provider = fakeProvider({
        id: 'test-provider',
        synthesizeImpl: async () => (fail ? { ok: false, error: 'upstream 500' } : { ok: true, audio: new Uint8Array([1, 2, 3, 4]) })
      })
      const audio = new Audio(new Map([[provider.id, provider]]), fakePluginManager(), silentLogger(), { systemProvider: provider.id, systemLang: 'en', systemVoice: 'v' }, cache)

      const observed: TTSResult[] = []
      const onResult = (r: TTSResult) => observed.push(r)

      // 1. First live synthesis succeeds -> notifies reset ({ provider })
      const first = await audio.tts({ provider: provider.id, text: 'cached', lang: 'en', voice: 'v' }, onResult)
      assert.ok(first)
      assert.deepEqual(observed, [{ provider: 'test-provider' }])

      // 2. Different text fails -> emits error
      fail = true
      const failed = await audio.tts({ provider: provider.id, text: 'other', lang: 'en', voice: 'v' }, onResult)
      assert.equal(failed, undefined)
      assert.equal(observed.length, 2)
      assert.equal('error' in observed[1] && observed[1].error, 'upstream 500')

      // 3. Disk cache hit for 'cached' must NOT emit success reset
      const hit = await audio.tts({ provider: provider.id, text: 'cached', lang: 'en', voice: 'v' }, onResult)
      assert.ok(hit)
      assert.equal(observed.length, 2)

      // 4. Subsequent live synthesis succeeds -> emits reset
      fail = false
      const liveOk = await audio.tts({ provider: provider.id, text: 'fresh', lang: 'en', voice: 'v' }, onResult)
      assert.ok(liveOk)
      assert.equal(observed.length, 3)
      assert.deepEqual(observed[2], { provider: 'test-provider' })
    })
  })

  it('cleans up cleanly on empty audio, timeout, and thrown exceptions without leaving temp files', async () => {
    await withTempDir(async (tempDir) => {
      const cache = new AudioCache({ dir: tempDir, synthesisTimeoutMs: 25, logger: silentLogger() })

      const emptyProvider = fakeProvider({ id: 'empty', synthesizeImpl: async () => ({ ok: true, audio: new Uint8Array(0) }) })
      const emptyRes = await cache.getOrCreate(emptyProvider, 'hello', 'en', 'v')
      assert.equal(emptyRes.ok, false)
      assert.match(emptyRes.error ?? '', /returned no audio/)

      const throwingProvider = fakeProvider({
        id: 'throw',
        synthesizeImpl: async () => {
          throw new Error('boom')
        }
      })
      const throwRes = await cache.getOrCreate(throwingProvider, 'hello', 'en', 'v')
      assert.equal(throwRes.ok, false)
      assert.match(throwRes.error ?? '', /failed unexpectedly/)

      let releaseLate!: () => void
      const slowProvider = fakeProvider({
        id: 'slow',
        synthesizeImpl: async () =>
          new Promise<SynthesisResult>((resolve) => {
            releaseLate = () => resolve({ ok: true, audio: new Uint8Array([9, 9]) })
          })
      })
      const timeoutRes = await cache.getOrCreate(slowProvider, 'hello', 'en', 'v')
      assert.equal(timeoutRes.ok, false)
      assert.match(timeoutRes.error ?? '', /timed out/)
      releaseLate()

      assert.deepEqual(readdirSync(tempDir), [])
    })
  })

  it('deduplicates concurrent in-flight misses and evicts old files while protecting recent and .tmp files', async () => {
    await withTempDir(async (tempDir) => {
      const cache = new AudioCache({ dir: tempDir, maxBytes: 10, maxAgeMs: 60_000, logger: silentLogger() })
      let synthCalls = 0
      const provider = fakeProvider({
        id: 'dedup',
        synthesizeImpl: async () => {
          synthCalls++
          await Promise.resolve()
          return { ok: true, audio: new Uint8Array(8) }
        }
      })

      const [a, b] = await Promise.all([cache.getOrCreate(provider, 'same', 'en', 'v'), cache.getOrCreate(provider, 'same', 'en', 'v')])
      assert.equal(synthCalls, 1)
      assert.equal(a.ok && b.ok, true)

      // Add an old file and a .tmp file, then run eviction at a future timestamp
      const oldFile = join(tempDir, 'old.pcm')
      const tmpFile = join(tempDir, 'partial.pcm.tmp')
      writeFileSync(oldFile, Buffer.alloc(12))
      writeFileSync(tmpFile, Buffer.alloc(12))
      const oldTime = new Date(Date.now() - RECENT_USE_MS - 120_000)
      utimesSync(oldFile, oldTime, oldTime)
      utimesSync(tmpFile, oldTime, oldTime)

      const evictRes = await cache.evict(Date.now())
      assert.equal(evictRes.removed, 1)
      assert.equal(existsSync(oldFile), false)
      assert.equal(existsSync(tmpFile), true)
    })
  })

  it('Audio.announceMember resolves fallbackTts lazily and skips it when a custom asset exists', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      mkdirSync(join(tempDir, 'assets', 'discord'), { recursive: true })
      writeFileSync(join(tempDir, 'assets', 'discord', 'user-1_join.wav'), 'RIFF')

      await withCwd(tempDir, async () => {
        let synthCalls = 0
        const provider = fakeProvider({
          id: 'failing',
          synthesizeImpl: async () => {
            synthCalls++
            return { ok: false, error: 'should not be called' }
          }
        })
        const cache = new AudioCache({ dir: cacheDir, logger: silentLogger() })
        const audio = new Audio(new Map([[provider.id, provider]]), fakePluginManager(), silentLogger(), { systemProvider: provider.id, systemLang: 'en', systemVoice: 'v' }, cache)
        const member: MemberView = { scope: { ...DISCORD_SCOPE, guildId: 'g1' }, userId: 'user-1', username: 'alice', displayName: 'Alice' }

        // Member has user-1_join.wav -> fallbackTts must NOT be invoked
        const { queue, enqueued } = fakeQueue()
        let fallbackCalls = 0
        const observed: TTSResult[] = []
        await audio.announceMember(
          queue,
          member,
          'join',
          undefined,
          () => {
            fallbackCalls++
            return { provider: provider.id, text: 'Alice joined', lang: 'en', voice: 'v' }
          },
          (r) => observed.push(r)
        )
        assert.equal(fallbackCalls, 0)
        assert.equal(synthCalls, 0)
        assert.equal(observed.length, 0)
        assert.equal(enqueued.length, 1)
        assert.match(enqueued[0].path, /user-1_join\.wav$/)

        // Member has no custom asset for stream_start -> fallbackTts IS invoked
        await audio.announceMember(
          queue,
          member,
          'stream_start',
          undefined,
          () => {
            fallbackCalls++
            return { provider: provider.id, text: 'Alice started streaming', lang: 'en', voice: 'v' }
          },
          (r) => observed.push(r)
        )
        assert.equal(fallbackCalls, 1)
        assert.equal(synthCalls, 1)
        assert.equal(observed.length, 1)
      })
    })
  })
})

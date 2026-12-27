import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { AudioCache } from '../../src/Audio/AudioCache'
import { languageOptions, OpenRouterTTS } from '../../src/Audio/Providers/OpenRouterTTS'
import { silentLogger, stubFetch, withTempDir } from '../helpers'

const signal = new AbortController().signal

function pcmResponse(samples: Int16Array, rate = 48000, channels = 2): Response {
  const bytes = new Uint8Array(samples.byteLength)
  bytes.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength))
  return new Response(bytes, {
    status: 200,
    headers: { 'content-type': `audio/pcm; rate=${rate}; channels=${channels}` }
  })
}

describe('OpenRouterTTS', () => {
  let restoreFetch: (() => void) | undefined

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  it('reports unavailableReason when apiKey is empty and available when set', () => {
    let key = ''
    const provider = new OpenRouterTTS(
      () => key,
      () => '',
      silentLogger()
    )
    assert.match(provider.unavailableReason() ?? '', /apiKey/)
    key = 'sk-or-test'
    assert.equal(provider.unavailableReason(), undefined)
  })

  it('parses voice@model, model-only, multiple @ signs, and rejects missing model', async () => {
    const bodies: Record<string, unknown>[] = []
    restoreFetch = stubFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return pcmResponse(new Int16Array([100, -100, 200, -200]))
    })

    const provider = new OpenRouterTTS(
      () => 'sk-or-secret',
      () => 'speak warmly',
      silentLogger()
    )

    // Missing model: empty string or trailing @
    for (const invalid of ['', 'alloy@']) {
      const res = await provider.synthesize('hi', 'en-US', invalid, signal)
      assert.equal(res.ok, false)
      assert.match(res.error, /requires a model/)
    }
    assert.equal(bodies.length, 0)

    // Standard voice@model
    const r1 = await provider.synthesize('hello', 'en_US', 'alloy@openai/gpt-audio', signal)
    assert.equal(r1.ok, true)
    assert.equal(bodies[0].voice, 'alloy')
    assert.equal(bodies[0].model, 'openai/gpt-audio')
    assert.equal(bodies[0].instructions, 'speak warmly')
    assert.equal(bodies[0].response_format, 'pcm')

    // Model only (no @)
    const r2 = await provider.synthesize('hello', '', 'openai/gpt-audio', signal)
    assert.equal(r2.ok, true)
    assert.equal('voice' in bodies[1], false)
    assert.equal('provider' in bodies[1], false)
    assert.equal(bodies[1].model, 'openai/gpt-audio')

    // Multiple @ signs split on the last @
    const r3 = await provider.synthesize('hello', 'ja', 'user@voice@vendor/model', signal)
    assert.equal(r3.ok, true)
    assert.equal(bodies[2].voice, 'user@voice')
    assert.equal(bodies[2].model, 'vendor/model')
  })

  it('maps language options and changes cacheSalt / cache path across instructions, voice, model, and lang', async () => {
    assert.deepEqual(languageOptions('auto'), { xai: { language: 'auto' } })
    assert.deepEqual(languageOptions('AUTO'), { xai: { language: 'auto' } })
    assert.deepEqual(languageOptions('en_US'), {
      // biome-ignore lint/style/useNamingConvention: OpenRouter provider option
      elevenlabs: { language_code: 'en' },
      xai: { language: 'en-US' }
    })
    assert.deepEqual(languageOptions('zh-TW'), {
      // biome-ignore lint/style/useNamingConvention: OpenRouter provider option
      elevenlabs: { language_code: 'zh' },
      xai: { language: 'zh-TW' }
    })

    let instructions = 'calm'
    const provider = new OpenRouterTTS(
      () => 'sk-or-test',
      () => instructions,
      silentLogger()
    )
    assert.equal(provider.cacheSalt(), 'calm')
    assert.equal(provider.cacheSalt(), 'calm')

    restoreFetch = stubFetch(async () => pcmResponse(new Int16Array([1, 2, 3, 4])))
    await withTempDir(async (tempDir) => {
      const cache = new AudioCache({ dir: tempDir, logger: silentLogger() })

      const p1 = await cache.getOrCreate(provider, 'hello', 'en-US', 'alloy@m1')
      const p2 = await cache.getOrCreate(provider, 'hello', 'en-US', 'alloy@m2')
      const p3 = await cache.getOrCreate(provider, 'hello', 'ja', 'alloy@m1')
      instructions = 'excited'
      assert.equal(provider.cacheSalt(), 'excited')
      const p4 = await cache.getOrCreate(provider, 'hello', 'en-US', 'alloy@m1')

      assert.equal(p1.ok && p2.ok && p3.ok && p4.ok, true)
      if (p1.ok && p2.ok && p3.ok && p4.ok) {
        const uniquePaths = new Set([p1.path, p2.path, p3.path, p4.path])
        assert.equal(uniquePaths.size, 4)
      }
    })
  })

  it('falls back from pcm to mp3 on format-related 400 and remembers mp3-only mode for subsequent requests', async () => {
    const formats: string[] = []
    restoreFetch = stubFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      formats.push(body.response_format)
      if (body.response_format === 'pcm') {
        return new Response('Unsupported response_format: pcm is not available', { status: 400 })
      }
      // Return valid PCM payload on mp3 retry to verify fallback + memory state without requiring external mp3 fixtures
      return pcmResponse(new Int16Array([50, -50, 100, -100]))
    })

    const provider = new OpenRouterTTS(
      () => 'sk-or-test',
      () => '',
      silentLogger()
    )

    const first = await provider.synthesize('hello', 'en-US', 'alloy@mp3-only-model', signal)
    assert.equal(first.ok, true)
    assert.deepEqual(formats, ['pcm', 'mp3'])

    // Subsequent call for the same model goes straight to mp3
    const second = await provider.synthesize('again', 'en-US', 'alloy@mp3-only-model', signal)
    assert.equal(second.ok, true)
    assert.deepEqual(formats, ['pcm', 'mp3', 'mp3'])

    // A different model still starts with pcm
    const other = await provider.synthesize('other', 'en-US', 'alloy@other-model', signal)
    assert.equal(other.ok, true)
    assert.deepEqual(formats, ['pcm', 'mp3', 'mp3', 'pcm', 'mp3'])
  })

  it('forgets mp3-only mode when a remembered model later rejects mp3 with a format 400', async () => {
    const formats: string[] = []
    let rejectMp3 = false
    restoreFetch = stubFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      formats.push(body.response_format)
      if (body.response_format === 'pcm' && !rejectMp3) {
        return new Response('pcm not supported', { status: 400 })
      }
      if (body.response_format === 'mp3' && rejectMp3) {
        return new Response('mp3 not supported', { status: 400 })
      }
      return pcmResponse(new Int16Array([10, 20, 30, 40]))
    })

    const provider = new OpenRouterTTS(
      () => 'sk-or-test',
      () => '',
      silentLogger()
    )

    assert.equal((await provider.synthesize('one', 'en', 'v@m', signal)).ok, true)
    rejectMp3 = true
    const failed = await provider.synthesize('two', 'en', 'v@m', signal)
    assert.equal(failed.ok, false)
    assert.match(failed.error, /400: mp3 not supported/)

    // Next call starts with pcm again because mp3 memory was cleared
    const recovered = await provider.synthesize('three', 'en', 'v@m', signal)
    assert.equal(recovered.ok, true)
    assert.deepEqual(formats, ['pcm', 'mp3', 'mp3', 'pcm'])
  })

  it('does not trigger mp3 fallback on non-format HTTP 400 errors', async () => {
    let calls = 0
    restoreFetch = stubFetch(async () => {
      calls++
      return new Response('{"error":"insufficient credits for sk-or-leak"}', { status: 400 })
    })

    const provider = new OpenRouterTTS(
      () => 'sk-or-leak',
      () => '',
      silentLogger()
    )

    const result = await provider.synthesize('hello', 'en', 'alloy@vendor/model', signal)
    assert.equal(calls, 1)
    assert.equal(result.ok, false)
    assert.match(result.error, /400:/)
    assert.equal(result.error.includes('sk-or-leak'), false)
    assert.match(result.error, /<redacted>/)
  })

  it('handles Content-Type decoding, PCM resampling, audio/mpeg decode errors, and JSON/empty/unsupported bodies', async (t) => {
    const provider = new OpenRouterTTS(
      () => 'sk-or-test',
      () => '',
      silentLogger()
    )

    await t.test('resamples 24kHz mono PCM to 48kHz stereo', async () => {
      restoreFetch = stubFetch(async () => pcmResponse(new Int16Array([1000, 2000]), 24000, 1))
      const resampled = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(resampled.ok, true)
      if (resampled.ok) {
        assert.equal(resampled.audio.byteLength, 16)
        const out = new Int16Array(resampled.audio.buffer, resampled.audio.byteOffset, resampled.audio.byteLength / 2)
        assert.equal(out[0], 1000)
        assert.equal(out[1], 1000)
        assert.equal(out[2], 1500)
        assert.equal(out[3], 1500)
      }
    })

    await t.test('rejects 200 JSON error body and empty body', async () => {
      restoreFetch?.()
      restoreFetch = stubFetch(
        async () =>
          new Response('{"error":"upstream failed"}', {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' }
          })
      )
      const jsonRes = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(jsonRes.ok, false)
      assert.match(jsonRes.error, /no usable audio/)

      restoreFetch()
      restoreFetch = stubFetch(
        async () =>
          new Response(new Uint8Array(0), {
            status: 200,
            headers: { 'content-type': 'audio/pcm; rate=48000; channels=2' }
          })
      )
      const emptyRes = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(emptyRes.ok, false)
      assert.match(emptyRes.error, /no usable audio/)
    })

    await t.test('rejects PCM missing rate or partial PCM frames', async () => {
      restoreFetch?.()
      restoreFetch = stubFetch(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'audio/pcm; channels=1' }
          })
      )
      const noRateRes = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(noRateRes.ok, false)
      assert.match(noRateRes.error, /unsupported content type \(audio\/pcm; channels=1\)/)

      restoreFetch()
      restoreFetch = stubFetch(
        async () =>
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'audio/pcm; rate=48000; channels=2' }
          })
      )
      const partialRes = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(partialRes.ok, false)
      assert.match(partialRes.error, /partial frame/)
    })

    await t.test('decodes audio/mpeg float32 to s16 PCM and rejects empty decoded output', async () => {
      let decoded: { channelData: Float32Array[]; sampleRate: number } = {
        channelData: [new Float32Array([1.5, -1.5]), new Float32Array([0.5, -0.5])],
        sampleRate: 48000
      }
      ;(provider as unknown as { decode: (mp3: Uint8Array) => Promise<typeof decoded> }).decode = async () => decoded
      restoreFetch?.()
      restoreFetch = stubFetch(
        async () =>
          new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
            status: 200,
            headers: { 'content-type': 'audio/mpeg' }
          })
      )
      const mpegOk = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(mpegOk.ok, true)
      if (mpegOk.ok) {
        const samples = new Int16Array(mpegOk.audio.buffer, mpegOk.audio.byteOffset, mpegOk.audio.byteLength / 2)
        assert.deepEqual([...samples], [0x7fff, Math.trunc(0.5 * 0x7fff), -0x8000, -0x4000])
      }

      decoded = { channelData: [new Float32Array(0)], sampleRate: 48000 }
      const mpegEmpty = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(mpegEmpty.ok, false)
      assert.match(mpegEmpty.error, /mp3 decoded to no audio/)
    })

    await t.test('rejects unsupported content-type', async () => {
      restoreFetch?.()
      restoreFetch = stubFetch(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'audio/wav' }
          })
      )
      const unsupportedRes = await provider.synthesize('hi', 'en', 'v@m', signal)
      assert.equal(unsupportedRes.ok, false)
      assert.match(unsupportedRes.error, /unsupported content type/)
    })
  })
})

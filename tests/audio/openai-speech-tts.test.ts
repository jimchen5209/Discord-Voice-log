import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import { AudioCache } from '../../src/Audio/AudioCache'
import { OpenAISpeechTTS } from '../../src/Audio/Providers/OpenAISpeechTTS'
import { silentLogger, stubFetch, withTempDir } from '../helpers'

const signal = new AbortController().signal
const ENDPOINT = 'http://127.0.0.1:8000/v1/audio/speech'

function makeProvider(config: { endpoint?: string; model?: string; apiKey?: string } = {}, id = 'f5-tts', logger = silentLogger()) {
  return new OpenAISpeechTTS(id, { type: 'openai-speech', endpoint: ENDPOINT, model: 'f5', apiKey: '', ...config }, logger)
}

function chunk(id: string, body: Buffer, size = body.length) {
  const header = Buffer.alloc(8)
  header.write(id, 'latin1')
  header.writeUInt32LE(size, 4)
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)])
}

interface WavOptions {
  rate?: number
  channels?: number
  encoding?: number
  bits?: number
  dataSize?: number
  extra?: Buffer
}

function makeWav(samples: number[], { rate = 24000, channels = 1, encoding = 1, bits = 16, dataSize, extra = Buffer.alloc(0) }: WavOptions = {}) {
  const fmt = Buffer.alloc(16)
  fmt.writeUInt16LE(encoding, 0)
  fmt.writeUInt16LE(channels, 2)
  fmt.writeUInt32LE(rate, 4)
  fmt.writeUInt32LE((rate * channels * bits) / 8, 8)
  fmt.writeUInt16LE((channels * bits) / 8, 12)
  fmt.writeUInt16LE(bits, 14)
  const data = Buffer.from(new Int16Array(samples).buffer)
  return chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', fmt), extra, chunk('data', data, dataSize)]))
}

function audioResponse(body: Uint8Array, type = 'audio/wav') {
  return new Response(new Uint8Array(body), { status: 200, headers: { 'content-type': type } })
}

function samplesOf(audio: Uint8Array) {
  return [...new Int16Array(audio.slice().buffer)]
}

describe('OpenAISpeechTTS', () => {
  let restoreFetch: (() => void) | undefined

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  // Synthesizes with one stubbed response
  async function synthesize(response: Response) {
    restoreFetch?.()
    restoreFetch = stubFetch(async () => response)
    return makeProvider().synthesize('hello', 'en-US', 'v', signal)
  }

  async function errorOf(response: Response) {
    const result = await synthesize(response)
    assert.equal(result.ok, false)
    return result.error
  }

  it('posts the OpenAI speech request to the endpoint, with a Bearer header only when apiKey is set', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = []
    restoreFetch = stubFetch(async (url, init) => {
      calls.push({ url: String(url), init })
      return audioResponse(makeWav([1, 2]))
    })
    assert.equal((await makeProvider().synthesize('你好', 'zh-TW', 'glados', signal)).ok, true)
    assert.equal((await makeProvider({ apiKey: 'sk-local' }).synthesize('hi', 'en', '', signal)).ok, true)

    assert.equal(calls[0].url, ENDPOINT)
    assert.equal(calls[0].init?.method, 'POST')
    // biome-ignore lint/style/useNamingConvention: OpenAI API field
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { model: 'f5', input: '你好', voice: 'glados', response_format: 'wav' })
    assert.equal(new Headers(calls[0].init?.headers).has('authorization'), false)
    assert.equal(JSON.parse(String(calls[1].init?.body)).voice, '')
    assert.equal(new Headers(calls[1].init?.headers).get('authorization'), 'Bearer sk-local')
  })

  it('converts WAV at 24 kHz and 32 kHz mono and 48 kHz stereo to 48 kHz stereo s16le', async () => {
    const from24k = await synthesize(audioResponse(makeWav([0, 100, 200, 300])))
    assert.equal(from24k.ok, true)
    assert.deepEqual(samplesOf(from24k.audio), [0, 0, 50, 50, 100, 100, 150, 150, 200, 200, 250, 250, 300, 300, 300, 300])

    const from32k = await synthesize(audioResponse(makeWav(new Array(3200).fill(7), { rate: 32000 })))
    assert.equal(from32k.ok, true)
    assert.equal(from32k.audio.length, 4800 * 4)

    const stereo = await synthesize(audioResponse(makeWav([1, 2, 3, 4], { rate: 48000, channels: 2 })))
    assert.equal(stereo.ok, true)
    assert.deepEqual(samplesOf(stereo.audio), [1, 2, 3, 4])
  })

  it('finds the data after other chunks and reads a streamed length of 0 or 0xFFFFFFFF to the end', async () => {
    // An odd-sized chunk has a padding byte after it
    for (const options of [{ extra: chunk('LIST', Buffer.from('odd')) }, { dataSize: 0 }, { dataSize: 0xffffffff }]) {
      const result = await synthesize(audioResponse(makeWav([5, 6], { rate: 48000, channels: 2, ...options })))
      assert.equal(result.ok, true)
      assert.deepEqual(samplesOf(result.audio), [5, 6])
    }
  })

  it('accepts audio/pcm only with a rate', async () => {
    const pcm = new Uint8Array(new Int16Array([1, 2]).buffer)
    const result = await synthesize(audioResponse(pcm, 'audio/pcm; rate=48000; channels=2'))
    assert.equal(result.ok, true)
    assert.deepEqual(samplesOf(result.audio), [1, 2])
    assert.match(await errorOf(audioResponse(pcm, 'audio/pcm')), /unsupported audio \(audio\/pcm/)
  })

  it('fails on audio it cannot use', async () => {
    const wav = makeWav([1, 2, 3, 4])
    assert.match(await errorOf(audioResponse(makeWav([1, 2], { encoding: 3, bits: 32 }))), /audio format 3, 32-bit/)
    assert.match(await errorOf(audioResponse(makeWav([1, 2], { bits: 24 }))), /24-bit/)
    assert.match(await errorOf(audioResponse(wav.subarray(0, -2))), /truncated/)
    assert.match(await errorOf(audioResponse(wav.subarray(0, 24))), /truncated fmt/)
    assert.match(await errorOf(audioResponse(wav.subarray(0, 36))), /no data chunk/)
    assert.match(await errorOf(audioResponse(makeWav([]))), /empty/)
    assert.match(await errorOf(audioResponse(makeWav([1, 2, 3], { channels: 2 }))), /partial frame/)
    assert.match(await errorOf(audioResponse(makeWav([1, 2], { rate: 1 }))), /invalid rate/)
    assert.match(await errorOf(audioResponse(makeWav([1, 2], { channels: 0 }))), /invalid rate or channel/)
    assert.match(await errorOf(audioResponse(new Uint8Array())), /no usable audio/)
    assert.match(await errorOf(audioResponse(Buffer.from('{"error":"x"}'), 'application/json')), /no usable audio \(application\/json/)
    assert.match(await errorOf(audioResponse(Buffer.from('ID3 mp3 data'), 'audio/mpeg')), /unsupported audio \(audio\/mpeg/)
  })

  it('requests a 5xx only once and returns only the provider and status', async () => {
    let calls = 0
    restoreFetch = stubFetch(async () => {
      calls++
      return new Response('busy', { status: 503 })
    })
    const busy = await makeProvider().synthesize('hi', '', '', signal)
    assert.equal(busy.ok, false)
    assert.equal(busy.error, 'f5-tts TTS failed: responded 503')
    assert.equal(calls, 1)
  })

  it('logs the HTTP error details without the key or input text', async () => {
    async function loggedError(body: string, text: string, apiKey: string) {
      restoreFetch?.()
      restoreFetch = stubFetch(async () => new Response(body, { status: 400 }))
      const logger = silentLogger()
      const errors: string[] = []
      logger.attachTransport((obj) => {
        if (obj._meta.logLevelName === 'ERROR') errors.push(String(obj[0]))
      })
      const result = await makeProvider({ apiKey }, 'f5-tts', logger).synthesize(text, 'en', 'v', signal)
      assert.deepEqual(result, { ok: false, error: 'f5-tts TTS failed: responded 400' })
      assert.equal(errors.length, 1)
      assert.match(errors[0], /<redacted>/)
      return errors[0]
    }

    const text = '小明 "加入" 頻道'
    const escaped = JSON.stringify({ error: `sk-local ${text}` }).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    for (const body of [`bad ${text} sk-local`, JSON.stringify({ error: `sk-local ${text}` }), escaped]) {
      const error = await loggedError(body, text, 'sk-local')
      assert.match(error, /responded 400: .*<text>/)
      assert.doesNotMatch(error, /sk-local|小明|加入|\\u/)
    }

    // A text that is part of the key must not stop the key from being redacted
    assert.doesNotMatch(await loggedError('rejected sk-local', 'sk', 'sk-local'), /local/)
    // Nor must JSON escapes in the body
    assert.doesNotMatch(await loggedError('{"error":"sk\\/local"}', 'hi', 'sk/local'), /local/)
    // A key with " or \ is escaped in JSON
    assert.doesNotMatch(await loggedError(JSON.stringify({ error: 'sk"lo\\cal' }), 'hi', 'sk"lo\\cal'), /cal/)
  })

  it('redacts the key when fetch rejects an invalid header value', async () => {
    const invalidKey = await makeProvider({ apiKey: ' sk-金鑰 ' }).synthesize('hi', '', '', signal)
    assert.equal(invalidKey.ok, false)
    assert.doesNotMatch(invalidKey.error, /金鑰/)
  })

  it('ends the request when the signal aborts', async () => {
    const controller = new AbortController()
    restoreFetch = stubFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        })
    )
    const pending = makeProvider().synthesize('hi', '', '', controller.signal)
    controller.abort()
    const result = await pending
    assert.equal(result.ok, false)
    assert.match(result.error, /aborted/)
  })

  it('is unavailable without a usable http(s) endpoint', () => {
    assert.equal(makeProvider().unavailableReason(), undefined)
    assert.equal(makeProvider({ endpoint: 'https://tts.example/v1/audio/speech' }).unavailableReason(), undefined)
    for (const endpoint of ['', '  ', 'not a url', '127.0.0.1:8000/v1', 'ftp://host/x', 'http://user:hunter2@host/x']) {
      const reason = makeProvider({ endpoint }).unavailableReason() ?? ''
      assert.match(reason, /tts\.providers\.f5-tts\.endpoint/)
      assert.doesNotMatch(reason, /hunter2/)
    }
  })

  it('caches per voice, endpoint and model, but not per apiKey', async () => {
    assert.equal(makeProvider({ apiKey: 'a' }).cacheSalt(), makeProvider({ apiKey: 'b' }).cacheSalt())
    restoreFetch = stubFetch(async () => audioResponse(makeWav([1, 2])))
    await withTempDir(async (dir) => {
      const cache = new AudioCache({ dir, logger: silentLogger() })
      const files = async (provider: OpenAISpeechTTS, voice: string) => {
        assert.equal((await cache.getOrCreate(provider, 'hi', 'en', voice)).ok, true)
        return readdirSync(dir).length
      }
      assert.equal(await files(makeProvider(), 'a'), 1)
      assert.equal(await files(makeProvider(), 'b'), 2)
      assert.equal(await files(makeProvider({ model: 'other' }), 'a'), 3)
      assert.equal(await files(makeProvider({ endpoint: 'http://127.0.0.1:9000/v1/audio/speech' }), 'a'), 4)
      assert.equal(await files(makeProvider({}, 'gpt-sovits'), 'a'), 5)
      assert.equal(await files(makeProvider({ apiKey: 'k' }), 'a'), 5)
    })
  })
})

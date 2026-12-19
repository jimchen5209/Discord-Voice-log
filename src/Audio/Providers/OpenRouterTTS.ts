import type { MPEGDecoderWebWorker } from 'mpg123-decoder'
import type { ILogObj, Logger } from 'tslog'
import { fetchWithRetry } from '../FetchWithRetry'
import type { SynthesisResult, TTSProvider } from '../TTSProvider'

// OpenRouter text to speech as 48kHz stereo pcm. pcm is requested first; a model that rejects the format (a 400 naming it)
// is retried once as mp3 and, when that works, asked for mp3 directly until it rejects mp3 too.
// The audio is decoded by its Content-Type (pcm with rate= and channels=, or mpeg) and resampled to 48kHz stereo.
// lang goes to the xAI and ElevenLabs language options, and instructions come from config.json
// A wrong voice or a too-long text is a 400 too, so only a 400 whose message names the format counts as a format rejection.
// shortcut: no real format rejection from OpenRouter has been seen, so the words are a guess; widen them if a model that rejects pcm logs a 400 without them
const FORMAT_ERROR = /response_format|\b(pcm|mp3)\b/i

export class OpenRouterTTS implements TTSProvider {
  public readonly id = 'openrouter'
  public readonly format = 'pcm'
  public readonly usesVoice = true
  private logger: Logger<ILogObj>
  private apiKey: () => string
  private instructions: () => string
  private mp3Models = new Set<string>()
  private mp3Decoder?: MPEGDecoderWebWorker
  // The decoder keeps state between decode() and reset(), so decodes run one at a time
  private decoding: Promise<unknown> = Promise.resolve()

  constructor(apiKey: () => string, instructions: () => string, logger: Logger<ILogObj>) {
    this.apiKey = apiKey
    this.instructions = instructions
    this.logger = logger.getSubLogger({ name: 'OpenRouterTTS' })
  }

  public unavailableReason() {
    return this.apiKey() ? undefined : 'tts.providers.openrouterTTS.apiKey is not set in config.json'
  }

  // Changing the instructions in config.json changes the audio, so cached files made with other instructions are not reused
  public cacheSalt() {
    return this.instructions()
  }

  private decode(mp3: Uint8Array) {
    const run = this.decoding.then(async () => {
      this.mp3Decoder ??= new (require('fix-esm').require('mpg123-decoder').MPEGDecoderWebWorker)() as MPEGDecoderWebWorker
      await this.mp3Decoder.ready
      try {
        return await this.mp3Decoder.decode(mp3)
      } finally {
        await this.mp3Decoder.reset()
      }
    })
    this.decoding = run.catch(() => undefined)
    return run
  }

  // Everything in the request body except response_format
  private requestBody(model: string, text: string, voice: string, lang: string) {
    const instructions = this.instructions()
    return {
      model,
      input: text,
      ...(voice ? { voice } : {}),
      ...(instructions ? { instructions } : {}),
      ...(lang ? { provider: { options: languageOptions(lang) } } : {})
    }
  }

  private request(apiKey: string, body: object, format: 'pcm' | 'mp3', signal: AbortSignal) {
    return fetchWithRetry('https://openrouter.ai/api/v1/audio/speech', {
      method: 'POST',
      // biome-ignore lint/style/useNamingConvention: HTTP header
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      // biome-ignore lint/style/useNamingConvention: OpenRouter API field
      body: JSON.stringify({ ...body, response_format: format }),
      signal
    })
  }

  // The voice name is voice_name@model_id, split on the last @ since model ids do not contain @; without an @ it is the model alone
  public async synthesize(text: string, lang: string, voiceModel: string, signal: AbortSignal): Promise<SynthesisResult> {
    const at = voiceModel.lastIndexOf('@')
    const voice = at === -1 ? '' : voiceModel.slice(0, at)
    const model = voiceModel.slice(at + 1)
    if (!model) {
      const message = 'OpenRouter TTS requires a model in the voice name (voice_name@model_id), but none was given'
      this.logger.error(message)
      return { ok: false, error: message }
    }
    const apiKey = this.apiKey()
    const redact = (value: string) => (apiKey ? value.replaceAll(apiKey, '<redacted>') : value)
    const errorDetail = async (res: Response) =>
      `${res.status}: ${
        redact(await res.text())
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300) || 'no error details'
      }`
    try {
      const remembered = this.mp3Models.has(model)
      const body = this.requestBody(model, text, voice, lang)
      let res = await this.request(apiKey, body, remembered ? 'mp3' : 'pcm', signal)
      let fellBack = false
      if (!res.ok) {
        const detail = await errorDetail(res)
        const formatError = res.status === 400 && FORMAT_ERROR.test(detail)
        if (remembered || !formatError) {
          if (formatError) this.mp3Models.delete(model)
          const message = `OpenRouter TTS API responded ${detail}`
          this.logger.error(message)
          return { ok: false, error: message }
        }
        this.logger.warn(`OpenRouter TTS rejected pcm for model ${model} (${detail}), retrying as mp3`)
        res = await this.request(apiKey, body, 'mp3', signal)
        if (!res.ok) {
          const message = `OpenRouter TTS API responded ${detail} (mp3 retry responded ${await errorDetail(res)})`
          this.logger.error(message)
          return { ok: false, error: message }
        }
        fellBack = true
      }
      const audio = await this.toPCM(res)
      if (fellBack && audio.ok) this.mp3Models.add(model)
      return audio
    } catch (error) {
      const message = `OpenRouter TTS request failed: ${redact(error instanceof Error ? error.message : String(error))}`
      this.logger.error(message)
      return { ok: false, error: message }
    }
  }

  private async toPCM(res: Response): Promise<SynthesisResult> {
    const type = res.headers.get('content-type') ?? ''
    const body = new Uint8Array(await res.arrayBuffer())
    if (body.length === 0 || /^application\/json\s*(;|$)/i.test(type)) {
      this.logger.error(`OpenRouter TTS returned no usable audio (${type || 'no content type'}, ${body.length} bytes)`)
      return { ok: false, error: `OpenRouter TTS returned no usable audio (${type || 'no content type'})` }
    }

    if (/^audio\/pcm\s*(;|$)/i.test(type)) {
      const rate = Number(/rate=(\d+)/i.exec(type)?.[1])
      const channels = Number(/channels=(\d+)/i.exec(type)?.[1] ?? '1')
      if (!rate || !channels) {
        this.logger.error(`OpenRouter TTS returned pcm without a valid rate or channels (${type}, ${body.length} bytes)`)
        return { ok: false, error: `OpenRouter TTS returned pcm without a valid rate or channels (${type})` }
      }
      if (body.length % (2 * channels) !== 0) {
        this.logger.error(`OpenRouter TTS returned a partial pcm frame (${type}, ${body.length} bytes)`)
        return { ok: false, error: `OpenRouter TTS returned a partial pcm frame (${type})` }
      }
      return { ok: true, audio: toStereo48k(new Int16Array(body.buffer, body.byteOffset, body.length / 2), rate, channels) }
    }

    if (/^audio\/mpeg\s*(;|$)/i.test(type)) {
      const { channelData, sampleRate } = await this.decode(body)
      const channels = Math.min(channelData.length, 2)
      const frames = channelData[0]?.length ?? 0
      if (!frames || !sampleRate) {
        this.logger.error(`OpenRouter TTS mp3 decoded to no audio (${body.length} bytes)`)
        return { ok: false, error: 'OpenRouter TTS mp3 decoded to no audio' }
      }
      const samples = new Int16Array(frames * channels)
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channels; c++) {
          const v = Math.max(-1, Math.min(1, channelData[c][i]))
          samples[i * channels + c] = v < 0 ? v * 0x8000 : v * 0x7fff // f32 to s16
        }
      }
      return { ok: true, audio: toStereo48k(samples, sampleRate, channels) }
    }

    this.logger.error(`OpenRouter TTS returned unsupported content type (${type || 'no content type'}, ${body.length} bytes)`)
    return { ok: false, error: `OpenRouter TTS returned unsupported content type (${type || 'no content type'})` }
  }
}

// OpenRouter forwards only the options of the provider that serves the request, so both are sent. Gemini, MiniMax
// and StepFun have no language option and take the language from the text or the voice.
export function languageOptions(lang: string) {
  // ElevenLabs answers auto with a 400; without its option it detects the language from the text
  if (lang.toLowerCase() === 'auto') return { xai: { language: 'auto' } }
  const tag = lang.replaceAll('_', '-') // en_US, as Google Translate takes it, is en-US in BCP 47
  return {
    // biome-ignore lint/style/useNamingConvention: OpenRouter provider option
    elevenlabs: { language_code: tag.split('-')[0].toLowerCase() }, // ISO 639-1
    xai: { language: tag } // BCP 47 or auto
  }
}

// Interleaved s16 at any rate to 48kHz stereo by linear interpolation, keeping the first two channels
function toStereo48k(input: Int16Array, rate: number, channels: number) {
  if (rate === 48000 && channels === 2) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  const frames = input.length / channels
  const step = rate / 48000
  const output = new Int16Array(Math.round(frames / step) * 2)
  for (let i = 0; i < output.length / 2; i++) {
    const pos = i * step
    const j = Math.floor(pos)
    const k = Math.min(j + 1, frames - 1)
    for (let c = 0; c < 2; c++) {
      const ch = Math.min(c, channels - 1)
      output[i * 2 + c] = Math.round(input[j * channels + ch] + (input[k * channels + ch] - input[j * channels + ch]) * (pos - j))
    }
  }
  return new Uint8Array(output.buffer)
}

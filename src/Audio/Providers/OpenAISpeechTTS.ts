import type { ILogObj, Logger } from 'tslog'
import type { OpenAISpeechTTSConfig } from '../../Config/Types'
import { pcmToStereo48k, wavToStereo48k } from '../Pcm'
import type { SynthesisResult, TTSProvider } from '../TTSProvider'

// A self-hosted server with OpenAI's POST /v1/audio/speech, asked for WAV and resampled to 48kHz stereo pcm.
// One instance per openai-speech entry of tts.providers, with the entry's key as its id.
export class OpenAISpeechTTS implements TTSProvider {
  public readonly id: string
  public readonly format = 'pcm'
  public readonly usesVoice = true
  private logger: Logger<ILogObj>
  private config: OpenAISpeechTTSConfig

  constructor(id: string, config: OpenAISpeechTTSConfig, logger: Logger<ILogObj>) {
    this.id = id
    this.config = config
    this.logger = logger.getSubLogger({ name: `OpenAISpeechTTS:${id}` })
  }

  public unavailableReason() {
    const { endpoint } = this.config
    const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined
    // fetch refuses a URL with a username or password, and its error would show them
    if (url && /^https?:$/.test(url.protocol) && !url.username && !url.password) return undefined
    return `tts.providers.${this.id}.endpoint in config.json must be an http:// or https:// URL without a username or password`
  }

  // The same voice name is another voice on another server or model
  public cacheSalt() {
    return JSON.stringify([this.config.endpoint, this.config.model])
  }

  // lang is not sent: the API has no field for it, and the server takes the language from the text.
  // No fetchWithRetry: a retry makes a local model synthesize again within the same 30 seconds.
  public async synthesize(text: string, _lang: string, voice: string, signal: AbortSignal): Promise<SynthesisResult> {
    const apiKey = this.config.apiKey.trim()
    // Also as written in JSON, where " and \ are escaped
    const redact = (value: string) => (apiKey ? value.replaceAll(JSON.stringify(apiKey).slice(1, -1), '<redacted>').replaceAll(apiKey, '<redacted>') : value)
    try {
      const res = await fetch(this.config.endpoint, {
        method: 'POST',
        // biome-ignore lint/style/useNamingConvention: HTTP header
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        // biome-ignore lint/style/useNamingConvention: OpenAI API field
        body: JSON.stringify({ model: this.config.model, input: text, voice, response_format: 'wav' }),
        signal
      })
      if (!res.ok) {
        // A broken error body must not replace the HTTP status with a stream error.
        const body = await res.text().catch(() => '')
        const detail = withoutText(redact(unescapeJSON(body)), text)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300)
        // VoiceLog compares the whole error, so keep text-dependent details in the log only.
        const message = `${this.id} TTS failed: responded ${res.status}`
        this.logger.error(`${message}: ${redact(detail) || 'no error details'}`)
        return { ok: false, error: message }
      }
      return { ok: true, audio: toPCM(new Uint8Array(await res.arrayBuffer()), res.headers.get('content-type') ?? '') }
    } catch (error) {
      const message = `${this.id} TTS failed: ${redact(error instanceof Error ? error.message : String(error))}`
      // fetch only says "fetch failed"; the code (such as ECONNREFUSED) is in its cause
      const code = error instanceof Error && (error.cause as { code?: string } | undefined)?.code
      this.logger.error(code ? `${message} (${code})` : message)
      return { ok: false, error: message }
    }
  }
}

function toPCM(body: Uint8Array, type: string) {
  if (body.length === 0 || /^application\/json\s*(;|$)/i.test(type)) throw new Error(`returned no usable audio (${type || 'no content type'}, ${body.length} bytes)`)
  if (/^RIFF.{4}WAVE/s.test(Buffer.from(body.subarray(0, 12)).toString('latin1'))) return wavToStereo48k(body)
  const rate = /^audio\/pcm\s*;.*\brate=(\d+)/i.exec(type)?.[1]
  if (rate) return pcmToStereo48k(body, Number(rate), Number(/\bchannels=(\d+)/i.exec(type)?.[1] ?? '1'))
  throw new Error(`returned unsupported audio (${type || 'no content type'}, ${body.length} bytes), expected WAV`)
}

// Normalize JSON escapes before redacting a key or text echoed by the server.
function unescapeJSON(body: string) {
  try {
    return JSON.stringify(JSON.parse(body))
  } catch {
    return body // Not JSON
  }
}

// Only after the key is redacted: a text that is part of the key would otherwise leave the rest of it unrecognised
function withoutText(body: string, text: string) {
  return text ? body.replaceAll(JSON.stringify(text).slice(1, -1), '<text>').replaceAll(text, '<text>') : body
}

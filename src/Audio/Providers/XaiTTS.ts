import { existsSync as exists } from 'node:fs'
import type { ILogObj, Logger } from 'tslog'
import { fetchWithRetry } from '../FetchWithRetry'
import type { SynthesisResult, TTSProvider } from '../TTSProvider'
import { XAI_TOKEN_FILE, xaiAccessToken } from './XaiOAuth'

// xAI text to speech as 48kHz pcm. xAI's pcm is mono s16le (there is no channel option), so each
// sample is played on both channels
export class XaiTTS implements TTSProvider {
  public readonly id = 'xai'
  public readonly format = 'pcm'
  public readonly usesVoice = true
  private logger: Logger<ILogObj>
  private apiKey: () => string

  constructor(apiKey: () => string, logger: Logger<ILogObj>) {
    this.apiKey = apiKey
    this.logger = logger.getSubLogger({ name: 'XaiTTS' })
  }

  public unavailableReason() {
    return this.apiKey() || exists(XAI_TOKEN_FILE) ? undefined : 'tts.providers.xaiTTS.apiKey is not set in config.json and there is no xAI login (run `pnpm xai:login`)'
  }

  public async synthesize(text: string, lang: string, voice: string, signal: AbortSignal): Promise<SynthesisResult> {
    const apiKey = this.apiKey()
    let token = apiKey
    const redact = (value: string) => [token, apiKey].reduce((acc, secret) => (secret ? acc.replaceAll(secret, '<redacted>') : acc), value)
    if (!token) {
      try {
        token = await xaiAccessToken()
      } catch (error) {
        // OAuth errors name local files and CLI commands, so keep details in the log only
        this.logger.error(`xAI TTS authentication failed: ${redact(error instanceof Error ? error.message : String(error))}`)
        return { ok: false, error: 'xAI TTS authentication failed' }
      }
    }
    try {
      const res = await fetchWithRetry('https://api.x.ai/v1/tts', {
        method: 'POST',
        // biome-ignore lint/style/useNamingConvention: HTTP header
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          language: lang,
          // biome-ignore lint/style/useNamingConvention: xAI API field
          ...(voice ? { voice_id: voice } : {}),
          // biome-ignore lint/style/useNamingConvention: xAI API field
          output_format: { codec: 'pcm', sample_rate: 48000 }
        }),
        signal
      })
      if (!res.ok) {
        const detail = redact(await res.text())
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300)
        const message = `xAI TTS API responded ${res.status}: ${detail || 'no error details'}`
        const hint = res.status === 403 && !apiKey ? '; the xAI login may not be allowed to use the API, set tts.providers.xaiTTS.apiKey instead' : ''
        this.logger.error(`${message}${hint}`)
        return { ok: false, error: message }
      }
      const type = res.headers.get('content-type') ?? ''
      const body = await res.arrayBuffer()
      // A 200 can still be an error body; reject error-shaped types, since xAI's pcm content-type is unconfirmed
      if (/json|text|html|xml/i.test(type)) {
        this.logger.error(`xAI TTS returned no usable pcm (${type || 'no content type'}, ${body.byteLength} bytes)`)
        return { ok: false, error: `xAI TTS returned no usable pcm (${type || 'no content type'})` }
      }
      if (body.byteLength % 2 !== 0) {
        this.logger.error(`xAI TTS returned an odd-length pcm body (${body.byteLength} bytes)`)
        return { ok: false, error: 'xAI TTS returned an odd-length pcm body' }
      }
      const mono = new Uint16Array(body)
      const stereo = new Uint16Array(mono.length * 2)
      mono.forEach((sample, i) => {
        stereo[i * 2] = stereo[i * 2 + 1] = sample
      })
      return { ok: true, audio: new Uint8Array(stereo.buffer) }
    } catch (error) {
      const message = `xAI TTS request failed: ${redact(error instanceof Error ? error.message : String(error))}`
      this.logger.error(message)
      return { ok: false, error: message }
    }
  }
}

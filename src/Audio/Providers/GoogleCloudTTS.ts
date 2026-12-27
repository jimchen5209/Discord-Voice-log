import type { ILogObj, Logger } from 'tslog'
import { fetchWithRetry } from '../FetchWithRetry'
import type { SynthesisResult, TTSProvider } from '../TTSProvider'

// Google Cloud Text-to-Speech (WaveNet voices), OGG Opus
export class GoogleCloudTTS implements TTSProvider {
  public static readonly id = 'google-cloud'
  public readonly id = GoogleCloudTTS.id
  public readonly format = 'ogg'
  public readonly usesVoice = true
  private logger: Logger<ILogObj>
  private apiKey: () => string

  constructor(apiKey: () => string, logger: Logger<ILogObj>) {
    this.apiKey = apiKey
    this.logger = logger.getSubLogger({ name: 'GoogleCloudTTS' })
  }

  public unavailableReason() {
    return this.apiKey() ? undefined : 'tts.providers.google-cloud.apiKey is not set in config.json'
  }

  public async synthesize(text: string, lang: string, voice: string, signal: AbortSignal): Promise<SynthesisResult> {
    const apiKey = this.apiKey()
    const redact = (value: string) => (apiKey ? value.replaceAll(apiKey, '<redacted>') : value)
    const url = 'https://content-texttospeech.googleapis.com/v1/text:synthesize?alt=json'
    const options = {
      body: JSON.stringify({
        input: { text },
        voice: { name: voice, languageCode: lang },
        audioConfig: { audioEncoding: 'OGG_OPUS' }
      }),
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Origin': 'https://explorer.apis.google.com',
        'X-Referer': 'https://explorer.apis.google.com'
      },
      method: 'POST',
      signal
    }
    try {
      const res = await fetchWithRetry(url, options)
      const data = await res.json().catch(() => undefined)
      if (!res.ok) {
        const detail = data?.error ? `${data.error.message} (Code: ${data.error.code})` : 'no error details'
        const message = redact(`Google TTS API responded ${res.status}: ${detail}`)
        this.logger.error(`Download TTS failed: ${message}`)
        return { ok: false, error: message }
      }
      if (typeof data?.audioContent !== 'string' || data.audioContent === '') {
        const message = 'Unable to get audio content from response'
        this.logger.error(`Download TTS failed: ${message}`)
        return { ok: false, error: message }
      }
      return { ok: true, audio: Buffer.from(data.audioContent, 'base64') }
    } catch (error) {
      const detail = redact(error instanceof Error ? error.message : String(error))
      this.logger.error(`Download TTS failed: ${detail}`, error)
      return { ok: false, error: `Google TTS request failed: ${detail}` }
    }
  }
}

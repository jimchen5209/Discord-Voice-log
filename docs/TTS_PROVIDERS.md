# Adding a TTS provider

A TTS provider turns text into audio bytes. Caching, queueing and playback are done by the audio module, so a provider is one class plus a line that registers it. The existing ones are in `src/Audio/Providers/`: `GoogleTranslateTTS.ts`, `GoogleCloudTTS.ts`, `XaiTTS.ts`, `OpenRouterTTS.ts` and `OpenAISpeechTTS.ts`.

A self-hosted model needs no new class: put it behind a server with an OpenAI-compatible `POST /v1/audio/speech` that returns 16-bit PCM WAV, and add it to `config.json` (see [Self-hosted servers](#self-hosted-servers)).

## The provider

Add `src/Audio/Providers/<Name>TTS.ts` with a class that implements `TTSProvider` from `src/Audio/TTSProvider.ts`:

- `id`: the provider id, for example `google-cloud`. It is the value of `"provider"` in a TTS file, a `/voice tts` choice, and part of the cache key, so do not change it later.
- `format`: `'ogg'` for OGG Opus, or `'pcm'` for raw 48 kHz stereo signed 16-bit little-endian. Convert anything else to one of these (`GoogleTranslateTTS` decodes mp3 to pcm; `XaiTTS` copies its mono pcm to both channels).
- `usesVoice`: `false` when the provider has no voices. The voice is then always empty and left out of the cache key.
- `unavailableReason()`: why the provider cannot be used right now, such as a missing API key, or `undefined`. `/voice tts` refuses a provider with a reason and logs the reason.
- `synthesize(text, lang, voice, signal)`: resolves to `{ ok: true, audio }` or `{ ok: false, error }` (`SynthesisResult`). Log the failure in English with the provider's logger and return `{ ok: false, error }` with a redacted, text-independent error message (sent to the voice channel, deduplicated per channel and provider); do not throw.
- `cacheSalt()` (optional): settings outside the request that change the audio, such as a value from `config.json`. When it returns a non-empty string, it is added to the cache key, so changing the setting synthesizes the texts again.

`lang` and `voice` come from the TTS file, or from `voice_lang` and `voice_name` of `/voice tts` for voice messages. Send them as given; they never go in the config.

Send every HTTP request through `fetchWithRetry` from `src/Audio/FetchWithRetry.ts` and pass it `signal`. It retries a 429, a 5xx or a network error up to twice, after 0.5 s then 1 s or the `Retry-After`, and returns the last response or throws the last error. `signal` aborts at the 30 second synthesis limit. Work that does not follow the signal, like decoding, is cut off by the same limit in `AudioCache`, which then logs an error and discards a late result. `OpenAISpeechTTS` is the exception: it uses `fetch` directly, as a retry would make a local model synthesize the text again within the same 30 seconds.

`src/Audio/Pcm.ts` converts 16-bit pcm or WAV at a sample rate of 8 kHz or more to the `'pcm'` format.

`AudioCache` stores the result in `caches/` under the md5 of `<id>:<text>-<lang>-<voice>`, with the extension `.opus` or `.pcm`. A non-empty `cacheSalt()` is added to the md5 input, so keys without one are unchanged. A failed or empty result is never cached, so the next announcement tries again.

## Registering it

Add an instance to `createProviders()` in `src/App/App.ts`. Nothing else lists providers: the `/voice tts` choices, TTS files with `"provider"` and voice messages all take the ids from there. The `/voice tts` choices are registered with Discord when the bot starts, so restart it. The bot's own announcements use `tts.systemVoice.provider` in `config.json` (default `google-cloud`); any registered id works there, and an unknown id stops the bot at startup with exit code 78.

## Credentials

An API key goes in `config.json` under the provider id, `tts.providers.<id>.apiKey`, like `tts.providers.google-cloud.apiKey` and `tts.providers.xai.apiKey`. Pass it to the provider as a getter, `() => config.<id>.apiKey` in `createProviders()`. Tokens from a login (OAuth) go in a fixed file in the project root with mode 0600, added to `.gitignore`, like `xai-oauth.json`. Never use `.env`, the home directory or any path outside the project.

A new provider config needs its interface and a field in `TTSProvidersConfig` in `src/Config/Types/TTS.ts`, a default in `defaultTTS()` in `src/Config/Defaults/TTS.ts`, and the merge in `mergeTTS` in `src/Config/Upgrade/TTS.ts` (one value per field, like `xai`, and the id in `BUILT_IN_KEYS`, so it is not read as a self-hosted server). Saving and the `tts` getter already cover the whole `tts` section. Any config addition bumps `CONFIG_VERSION` in `src/Config/Upgrade/index.ts`: on the first start with the new code, the bot backs up the old file to `config-<old version>.json`, writes the new one and exits with code 78 (see [Exit code 78](UPGRADING.md#exit-code-78)). Update the README note about the first start after upgrading to name the new version.

## Self-hosted servers

Every entry of `tts.providers` with `"type": "openai-speech"` becomes an `OpenAISpeechTTS` with the entry's key as its provider id; the [README](../README.md#voice-activity-sound) has an example and the fields. The key:

- takes 1 to 64 letters, digits, `-` or `_`, and cannot be `__proto__`, `prototype` or `constructor`;
- cannot be a built-in provider id (`google-translate`, `google-cloud`, `xai`, `openrouter`) or one of its old config keys (`googleTTS`, `xaiTTS`, `openrouterTTS`);
- must be written only once, as JSON keeps only the last of repeated keys and the bot cannot tell.

An entry that breaks the first two rules, has no valid `type` or has an unknown field stops the bot at startup with exit code 78. Discord allows 25 choices for an option, so `/voice tts` has room for 21 self-hosted servers next to the 4 built-in providers.

The server gets `{ "model", "input", "voice", "response_format": "wav" }` and answers 200 with a 16-bit PCM WAV, or a 4xx or 5xx with the reason. It should answer 400 to an unknown `voice` instead of using another one, since the audio is cached under the requested voice.

## Checklist

1. `src/Audio/Providers/<Name>TTS.ts` implements `TTSProvider`, and `synthesize` logs and returns `{ ok: false, error }` on failure.
2. Every request goes through `fetchWithRetry` with `signal`.
3. The provider is in `createProviders()` in `src/App/App.ts`.
4. Credentials are in `config.json` or a git-ignored 0600 file in the project root, never `.env` or outside the project.
5. A config addition bumps `configVersion` and updates the README upgrade note.
6. The README has a setup section like the Google and xAI ones: what to set or run, the TTS file, and where `lang` and `voice` come from.
7. `pnpm build` and `pnpm biome:ci` pass.

## Skeleton

```ts
import type { ILogObj, Logger } from 'tslog'
import { fetchWithRetry } from '../FetchWithRetry'
import type { SynthesisResult, TTSProvider } from '../TTSProvider'

// Example TTS, OGG Opus
export class ExampleTTS implements TTSProvider {
  public readonly id = 'example'
  public readonly format = 'ogg'
  public readonly usesVoice = true
  private logger: Logger<ILogObj>
  private apiKey: () => string

  constructor(apiKey: () => string, logger: Logger<ILogObj>) {
    this.apiKey = apiKey
    this.logger = logger.getSubLogger({ name: 'ExampleTTS' })
  }

  public unavailableReason() {
    return this.apiKey() ? undefined : 'tts.providers.example.apiKey is not set in config.json'
  }

  public async synthesize(text: string, lang: string, voice: string, signal: AbortSignal): Promise<SynthesisResult> {
    try {
      const res = await fetchWithRetry('https://tts.example.com/v1/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': this.apiKey() },
        body: JSON.stringify({ text, lang, voice }),
        signal
      })
      if (!res.ok) {
        const message = `Example TTS API responded ${res.status}`
        this.logger.error(message)
        return { ok: false, error: message }
      }
      return { ok: true, audio: new Uint8Array(await res.arrayBuffer()) }
    } catch (error) {
      const message = `Example TTS request failed: ${error instanceof Error ? error.message : String(error)}`
      this.logger.error(message)
      return { ok: false, error: message }
    }
  }
}
```

Then in `createProviders()` in `src/App/App.ts`:

```ts
return [/* ... */, new ExampleTTS(() => config.example.apiKey, logger)]
```

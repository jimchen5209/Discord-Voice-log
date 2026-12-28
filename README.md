# Discord-Voice-log [![CircleCI](https://circleci.com/gh/jimchen5209/Discord-Voice-log.svg?style=svg)](https://circleci.com/gh/jimchen5209/Discord-Voice-log)

## How to use

1. Install [node.js](https://nodejs.org/en/) (Recommend using [nvm](https://github.com/nvm-sh/nvm)), [pnpm](https://pnpm.io/), [ffmpeg](https://ffmpeg.org/)
2. Clone this repo
3. Install dependencies with `pnpm install`
4. Generate Prisma Client:
  ```bash
  pnpm db:generate
  ```
5. Build with `pnpm build:prod`
6. Run `node dist` the first time to generate `config.json`
7. Fill `config.json` with your bot tokens and settings. The Discord bot goes in `platform.discord` (`enabled: true` runs it). `platform.fluxer` lists Fluxer instances (official and self-hosted), each with a stable `id` that must never change once used; they are disabled by default. An enabled Fluxer instance logs joins and leaves and takes commands by mentioning the bot, e.g. `@VoiceLog help`; set `"voice": true` on it to also try voice (experimental); see [Fluxer](docs/UPGRADING.md#fluxer).
8. Initialize the database and data with:
  ```bash
  pnpm migrate
  ```
  *(Note: This project now uses SQLite via Prisma ORM (v7) with `better-sqlite3` driver for simplified setup)*
9. Install `pm2` via `npm install -g pm2` (Optional but recommended)
10. Start the bot with `pnpm start` (same as `node dist`) or `pm2 reload ecosystem.config.js`
11. When inviting bot to your server, be sure to enable these permission at least  
![image](https://user-images.githubusercontent.com/10269287/149659808-a51a571f-7ef2-43cf-b415-6220a56847a4.png)  
12. This bot uses slash command, type `/` in server chat and start configuring the bot
![image](https://user-images.githubusercontent.com/10269287/149659879-8be3aecb-d8b6-4a7c-b06f-43776dfe2233.png)

## Upgrading

1. Stop the bot.
2. `git pull`
3. `pnpm install`
4. `pnpm db:generate`
5. `pnpm build:prod`
6. `pnpm migrate` (when there is something to migrate, it backs up your data first)
7. `pnpm start`

The bot does not migrate on its own: when its data needs migrating, it exits with code 78, and pm2 does not restart it. After the configVersion bump, the first `pm2 deploy` stops at `pnpm migrate` (it backs up the old config as `config-<old version>.json` and exits 78); check `config.json` and deploy again. When upgrading by hand, step 6 stops the same way before it migrates any data: check `config.json`, then run `pnpm migrate` again before step 7. For backups, restoring one and what to do when a migration fails, see [docs/UPGRADING.md](docs/UPGRADING.md).

## Database Migration

If you are upgrading from an older version that used MongoDB, see the [MongoDB to SQLite migration guide](docs/migration/MONGODB_TO_SQLITE_MIGRATION.md); `pnpm migrate` imports the `mongoexport` dump when it finds one.

## Voice Activity Sound

 For the voice activity sound, put the following file into `assets/discord/` folder (each platform has its own folder, so the same user ID on another platform is a different person):
```
<User ID>_join.wav --Connected to the channel
<User ID>_left.wav --Left the channel
<User ID>_switched_out.wav --Switched out from the channel
<User ID>_switched_in.wav --Switched into the channel
<User ID>_connection_added.wav --(Fluxer, optional) Opened another connection in a channel they are already in
<User ID>_connection_removed.wav --(Fluxer, optional) Closed one connection but still has another in the channel
<User ID>_stream_start.wav --(optional) Started streaming (screen share) in the channel
<User ID>_stream_end.wav --(optional) Stopped streaming in the channel
```
`connection_added` / `connection_removed` (as files or as the json keys below) fall back to the event that caused them (`join` / `left`, or `switched_in` / `switched_out` when the connection moved) when not set.
or place `<User ID>.json` into `assets/discord/` folder with:
```json
{
  "provider": "google-translate",
  "lang": "<language from google translate>",
  "join": "<Text when connected to the channel>",
  "left": "<Text when left the channel>",
  "switched_out": "<Text when switched out from the channel>",
  "switched_in": "<Text when switched into to the channel>"
}
```
If you want to use the new google cloud text to speech, set `tts.providers.google-cloud.apiKey` in the config, and json content is:
```json
{
  "provider": "google-cloud",
  "lang": "<language from google cloud>",
  "voice": "<voice from google cloud>",
  "join": "<Text when connected to the channel>",
  "left": "<Text when left the channel>",
  "switched_out": "<Text when switched out from the channel>",
  "switched_in": "<Text when switched into to the channel>"
}
```
`lang` and `voice` available from https://cloud.google.com/text-to-speech/docs/voices

If you want to use xAI text to speech, set `tts.providers.xai.apiKey` in the config, or run `pnpm build` and then `pnpm xai:login` in the project root to sign in once in the browser, and json content is:
```json
{
  "provider": "xai",
  "lang": "<xAI language code, or auto>",
  "voice": "<xAI voice, such as eve, or a custom voice ID>",
  "join": "<Text when connected to the channel>",
  "left": "<Text when left the channel>",
  "switched_out": "<Text when switched out from the channel>",
  "switched_in": "<Text when switched into to the channel>"
}
```
`lang` is an [xAI language code](https://docs.x.ai/developers/model-capabilities/audio/text-to-speech#supported-languages) or `auto`, and `voice` is an [xAI voice](https://docs.x.ai/developers/model-capabilities/audio/text-to-speech#voices) such as `eve` or a custom voice ID. Both are sent as given; an empty `voice` uses xAI's default. When a server's `/voice tts` switches to xai, set `voice_lang` and `voice_name` to xAI values too.

If the login stops working, the bot logs an error and skips that text: run `pnpm xai:login` again, or set `tts.providers.xai.apiKey` if xAI answers 403.

The login reuses the Grok CLI client id and is not an officially supported third-party use, so it may stop working; `tts.providers.xai.apiKey` is the fallback.

The login is saved to `xai-oauth.json` next to `config.json`; delete it to sign out.

If you want to use OpenRouter text to speech, set `tts.providers.openrouter.apiKey` (an [OpenRouter API key](https://openrouter.ai/settings/keys)) in the config, and json content is:
```json
{
  "provider": "openrouter",
  "lang": "<language, such as en-US or auto>",
  "voice": "<voice_name@model_id, such as eve@x-ai/grok-voice-tts-1.0>",
  "join": "<Text when connected to the channel>",
  "left": "<Text when left the channel>",
  "switched_out": "<Text when switched out from the channel>",
  "switched_in": "<Text when switched into to the channel>"
}
```
The bot supports the xAI, Gemini, ElevenLabs, MiniMax and StepFun speech models on OpenRouter, for example `x-ai/grok-voice-tts-1.0`, `google/gemini-3.8-flash-tts`, `elevenlabs/eleven-flash-v2.5`, `minimax/speech-2.8-turbo` and `stepfun/stepaudio-3-tts`. Other OpenRouter speech models get a plain request: the model, the voice, the text, the audio format and the instructions when set, without a language option.

- `voice` (and `voice_name` in `/voice tts`) is `voice_name@model_id`, split on the last `@`, such as `eve@x-ai/grok-voice-tts-1.0`, `Kore@google/gemini-3.8-flash-tts`, `george@elevenlabs/eleven-flash-v2.5`, `English_expressive_narrator@minimax/speech-2.8-turbo` or `lively-girl@stepfun/stepaudio-3-tts`. The [speech models API](https://openrouter.ai/api/v1/audio/speech/models) lists every model and its voices (`supported_parameters.voice`). Without an `@`, the whole string is the model and no voice is sent, as with nothing before the `@`; OpenRouter then serves the request only from a provider with a default voice and rejects it otherwise.
- `lang` (and `voice_lang` in `/voice tts`) is sent as xAI's language option as a BCP 47 tag (`en_US` is sent as `en-US`) and as ElevenLabs' as the base code (`en-US` is sent as `en`); OpenRouter forwards only the option of the provider that serves the request. `auto` is sent to xAI only, which then detects the language from the text, and ElevenLabs detects it without the option. Gemini, MiniMax and StepFun take the language from the text or the voice (MiniMax voice names include the language, such as `English_expressive_narrator`). The server default `voice_lang` is `en-US`, so set it with `/voice tts` when the voice messages are in another language.
- `tts.providers.openrouter.instructions` in the config holds delivery instructions, such as `Speak in a calm voice.`, sent with every OpenRouter request when it is not empty. Of the supported models only Gemini takes them; requests to the others still succeed with instructions set. Put directions there, not in the text: Gemini reads the text verbatim, so directions written in it are spoken. Changing the instructions makes the bot synthesize cached texts again.
- Some OpenRouter speech models are language models, so the text they read (such as user or channel names) can act as instructions to them: they may then say something other than the text.
- When a request fails, the bot logs the error; for a member announcement it plays the member's wav file instead, if there is one.

If you want to use a self-hosted text to speech server with an OpenAI-compatible `POST /v1/audio/speech` (such as a server for F5-TTS or GPT-SoVITS), add it to `tts.providers` in the config under a name of your choice, as many as you need:
```json
"tts": {
  "providers": {
    "google-cloud": { "apiKey": "" },
    "xai": { "apiKey": "" },
    "openrouter": { "apiKey": "", "instructions": "" },
    "f5-tts": {
      "type": "openai-speech",
      "endpoint": "http://127.0.0.1:8000/v1/audio/speech",
      "model": "f5-tts",
      "apiKey": ""
    },
    "gpt-sovits": {
      "type": "openai-speech",
      "endpoint": "http://127.0.0.1:9881/v1/audio/speech",
      "model": "gpt-sovits",
      "apiKey": ""
    }
  }
}
```
and json content is:
```json
{
  "provider": "<the name in tts.providers, such as f5-tts>",
  "lang": "zh-TW",
  "voice": "<voice name on your server>",
  "join": "<Text when connected to the channel>",
  "left": "<Text when left the channel>",
  "switched_out": "<Text when switched out from the channel>",
  "switched_in": "<Text when switched into to the channel>"
}
```
- The name is the provider id, used in the json files, `/voice tts` and `tts.systemVoice.provider`, so do not change it later. It takes 1 to 64 letters, digits, `-` or `_`, and cannot be the name of a built-in provider. Write each name only once: when it is repeated, only the last entry is read. Restart the bot after adding one.
- `type` is always `openai-speech`, and `endpoint` is the full URL of the request; nothing is added to it. `model` and `apiKey` are optional; `apiKey` is sent as a Bearer token when it is not empty. Any other field, such as a misspelled one, stops the bot at startup.
- `lang` is not sent: the server takes the language from the text. It must still have a value in the json file, as a file with an empty `lang` is not spoken.
- `voice` (and `voice_name` in `/voice tts`) is sent as given. When a server's `/voice tts` or `/voice fallback set` switches to a self-hosted provider, set `voice_name` to a voice on your server too, and set `tts.systemVoice.voice` when `tts.systemVoice.provider` is one: a value that was never set, or an empty `tts.systemVoice.voice`, is a Google voice name, which your server may reject.
- The server must answer with a 16-bit PCM WAV, at a sample rate of 8 kHz or more, within 30 seconds, including any time the request waits in its queue. MP3 is not supported. A failed request is not retried.

The first start after upgrading to config version 6.2 saves the old file as `config-<old version>.json` and exits; check `config.json` and start again. The provider settings in it have new names, see [docs/UPGRADING.md](docs/UPGRADING.md#provider-config-keys-and-generic-http-tts-config-version-62). If an old and a new name hold different values, or `tts.providers` has an unknown key, it exits without a backup and leaves `config.json` unchanged: fix the paths it logs and start again.

Files in the old format (`use_wave_tts` instead of `provider`) are converted by `pnpm migrate` when upgrading to [data version](docs/UPGRADING.md#data-version) 2; see the [TTS provider migration guide](docs/migration/TTS_PROVIDER_MIGRATION.md). Files added later must use `provider`; files without a usable `provider` are skipped with an error. Upgrading to data version 3 moves the files from `assets/` into `assets/discord/`; files put directly into `assets/` after that are not read (the bot logs a warning at startup).

Example:

```json
{
  "provider": "google-translate",
  "lang": "en_US",
  "join": "Jim joined the channel",
  "left": "Jim left the channel",
  "switched_out": "Jim switched out from the channel",
  "switched_in": "Jim switched into  the channel"
}
```
```json
{
  "provider": "google-cloud",
  "lang": "en-GB",
  "voice": "en-GB-Wavenet-B",
  "join": "Jim joined the channel",
  "left": "Jim left the channel",
  "switched_out": "Jim switched out from the channel",
  "switched_in": "Jim switched into  the channel"
}
```
```json
{
  "provider": "xai",
  "lang": "en",
  "voice": "eve",
  "join": "Jim joined the channel",
  "left": "Jim left the channel",
  "switched_out": "Jim switched out from the channel",
  "switched_in": "Jim switched into  the channel"
}
```
```json
{
  "provider": "openrouter",
  "lang": "en-US",
  "voice": "eve@x-ai/grok-voice-tts-1.0",
  "join": "Jim joined the channel",
  "left": "Jim left the channel",
  "switched_out": "Jim switched out from the channel",
  "switched_in": "Jim switched into  the channel"
}
```

When a member has nothing set for an event and the server turned on `/voice fallback set enabled:true`, the bot speaks a default text (e.g. "Jim joined the channel.") with the server's fallback voice. Unset voice fields (`provider`, `voice_lang`, `voice_name`) fall back to `tts.systemVoice` from `config.json`, while `message_lang` intentionally defaults to `en_US` (independent of `/log language`) to match the default `en-US` system voice; set `message_lang` with `/voice fallback set` to change it, or run `/voice fallback reset` to clear overrides back to defaults.

To add another TTS provider, see [docs/TTS_PROVIDERS.md](docs/TTS_PROVIDERS.md).

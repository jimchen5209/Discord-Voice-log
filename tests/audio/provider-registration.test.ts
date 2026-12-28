import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { MPEGDecoderWebWorker } from 'mpg123-decoder'
import { createProviders } from '../../src/App/App'
import type { TTSProvider } from '../../src/Audio/TTSProvider'
import { defaultTTS } from '../../src/Config/Defaults'
import type { OpenAISpeechTTSConfig } from '../../src/Config/Types'
import { mergeTTS } from '../../src/Config/Upgrade/TTS'
import { silentLogger, withCwd, withTempDir } from '../helpers'

const BUILT_IN = ['google-translate', 'google-cloud', 'xai', 'openrouter']

describe('createProviders', () => {
  let providers: TTSProvider[] = []

  // GoogleTranslateTTS starts its decoder's worker when created, which would keep the test process running
  afterEach(async () => {
    const { mp3Decoder } = providers[0] as unknown as { mp3Decoder: MPEGDecoderWebWorker }
    await mp3Decoder.ready
    await mp3Decoder.free()
  })

  it('registers only the built-in providers by default, and names their config path when the key is missing', async () => {
    providers = createProviders(defaultTTS().providers, silentLogger())
    assert.deepEqual(
      providers.map((provider) => provider.id),
      BUILT_IN
    )
    // A self-hosted entry cannot take the id of any of them
    for (const { id } of providers) assert.equal(mergeTTS({ tts: { providers: { [id]: { type: 'openai-speech', endpoint: 'http://127.0.0.1:8000' } } } }).problems.length, 1, id)
    // In an empty directory, as xAI also accepts a login file
    await withTempDir((dir) =>
      withCwd(dir, () => {
        for (const provider of providers.slice(1)) assert.ok(provider.unavailableReason()?.startsWith(`tts.providers.${provider.id}.apiKey is not set`))
      })
    )
  })

  it('reads the built-in keys by provider id and registers each self-hosted entry under its key', () => {
    const selfHosted: OpenAISpeechTTSConfig = { type: 'openai-speech', endpoint: 'http://127.0.0.1:8000/v1/audio/speech', model: '', apiKey: '' }
    providers = createProviders(
      { 'google-cloud': { apiKey: 'g' }, xai: { apiKey: 'x' }, openrouter: { apiKey: 'o', instructions: '' }, 'f5-tts': selfHosted, 'gpt-sovits': selfHosted },
      silentLogger()
    )
    assert.deepEqual(
      providers.map((provider) => provider.id),
      [...BUILT_IN, 'f5-tts', 'gpt-sovits']
    )
    for (const provider of providers) assert.equal(provider.unavailableReason(), undefined)
  })
})

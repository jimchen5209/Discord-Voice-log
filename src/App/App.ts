import { type ILogObj, Logger } from 'tslog'
import { Audio } from '../Audio/Audio'
import { GoogleCloudTTS } from '../Audio/Providers/GoogleCloudTTS'
import { GoogleTranslateTTS } from '../Audio/Providers/GoogleTranslateTTS'
import { OpenAISpeechTTS } from '../Audio/Providers/OpenAISpeechTTS'
import { OpenRouterTTS } from '../Audio/Providers/OpenRouterTTS'
import { XaiTTS } from '../Audio/Providers/XaiTTS'
import type { TTSProvider } from '../Audio/TTSProvider'
import { Config } from '../Config'
import type { TTSProvidersConfig } from '../Config/Types'
import { PluginManager } from '../Plugin/Core'
import { EXIT_NO_RESTART } from '../Shared/ExitCode'
import { Lang } from '../Shared/Lang'
import { loggerOptions } from '../Shared/Logger'

export interface App {
  mainLogger: Logger<ILogObj>
  config: Config
  lang: Lang
  audio: Audio
  pluginManager: PluginManager
}

let app: App | undefined

// Composition root: register providers by id here (or inject one) without touching the audio module
export function createProviders(config: TTSProvidersConfig, logger: Logger<ILogObj>): TTSProvider[] {
  return [
    new GoogleTranslateTTS(logger),
    new GoogleCloudTTS(() => config['google-cloud'].apiKey, logger),
    new XaiTTS(() => config.xai.apiKey, logger),
    new OpenRouterTTS(
      () => config.openrouter.apiKey,
      () => config.openrouter.instructions,
      logger
    ),
    // Self-hosted ones; the built-in entries have no type
    ...Object.entries(config).flatMap(([id, entry]) => ('type' in entry ? [new OpenAISpeechTTS(id, entry, logger)] : []))
  ]
}

export function createApp(): App {
  if (app) throw new Error('createApp() called twice')

  const mainLogger = new Logger(loggerOptions)
  const config = new Config(mainLogger)
  const lang = new Lang(mainLogger)
  const pluginManager = new PluginManager(mainLogger)
  const providers = createProviders(config.tts.providers, mainLogger)
  const systemProvider = config.tts.systemVoice.provider
  if (!providers.some((provider) => provider.id === systemProvider)) {
    mainLogger.fatal(`Unknown tts.systemVoice.provider "${systemProvider}". Available: ${providers.map((provider) => provider.id).join(', ')}`)
    process.exit(EXIT_NO_RESTART)
  }
  const audio = new Audio(new Map(providers.map((provider) => [provider.id, provider])), pluginManager, mainLogger, {
    systemProvider,
    systemLang: config.tts.systemVoice.lang,
    systemVoice: config.tts.systemVoice.voice
  })

  app = { mainLogger, config, lang, pluginManager, audio }
  return app
}

export function getApp(): App {
  if (!app) throw new Error('getApp() called before createApp()')
  return app
}

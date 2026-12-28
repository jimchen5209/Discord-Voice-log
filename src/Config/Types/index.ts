import type { PlatformConfig } from './Platform'
import type { SQLiteConfig } from './SQLite'
import type { TTSConfig } from './TTS'

export type { DiscordConfig, FluxerInstanceConfig, PlatformConfig } from './Platform'
export type { SQLiteConfig } from './SQLite'
export type { GoogleTTSConfig, OpenAISpeechTTSConfig, OpenRouterTTSConfig, SystemVoiceConfig, TTSConfig, TTSProvidersConfig, XaiTTSConfig } from './TTS'

export interface ConfigValue {
  configVersion: number
  platform: PlatformConfig
  tts: TTSConfig
  sqlite: SQLiteConfig
  debug: boolean
}

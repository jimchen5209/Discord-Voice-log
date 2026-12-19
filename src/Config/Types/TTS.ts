export interface GoogleTTSConfig {
  apiKey: string
}

export interface XaiTTSConfig {
  apiKey: string
}

export interface OpenRouterTTSConfig {
  apiKey: string
  // Sent as instructions with every OpenRouter request when not empty
  instructions: string
}

export interface SystemVoiceConfig {
  provider: string
  lang: string
  voice: string
}

export interface TTSProvidersConfig {
  googleTTS: GoogleTTSConfig
  xaiTTS: XaiTTSConfig
  openrouterTTS: OpenRouterTTSConfig
}

export interface TTSConfig {
  providers: TTSProvidersConfig
  systemVoice: SystemVoiceConfig
}

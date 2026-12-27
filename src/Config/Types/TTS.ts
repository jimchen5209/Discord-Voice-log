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

export interface OpenAISpeechTTSConfig {
  type: 'openai-speech'
  // The full URL of the request, including /v1/audio/speech
  endpoint: string
  model: string
  // Sent as a Bearer token when not empty
  apiKey: string
}

export interface SystemVoiceConfig {
  provider: string
  lang: string
  voice: string
}

// Keyed by provider id
export interface TTSProvidersConfig {
  'google-cloud': GoogleTTSConfig
  xai: XaiTTSConfig
  openrouter: OpenRouterTTSConfig
  // Any other key is a self-hosted OpenAISpeechTTSConfig; the union is only there for the keys above
  [id: string]: GoogleTTSConfig | XaiTTSConfig | OpenRouterTTSConfig | OpenAISpeechTTSConfig
}

export interface TTSConfig {
  providers: TTSProvidersConfig
  systemVoice: SystemVoiceConfig
}

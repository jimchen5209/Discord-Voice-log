import { defaultSystemVoice } from '../Defaults'
import type { OpenAISpeechTTSConfig, SystemVoiceConfig, TTSConfig, TTSProvidersConfig } from '../Types'

// An entry of tts.providers as read from disk; type, endpoint and model are only in self-hosted ones
interface RawProvider {
  type?: unknown
  endpoint?: unknown
  model?: unknown
  apiKey?: string
  instructions?: string
}

export interface RawTTSConfig {
  tts?: {
    providers?: Record<string, RawProvider | null>
    systemVoice?: Partial<SystemVoiceConfig>
  }
  googleTTS?: { apiKey?: string }
  xaiTTS?: { apiKey?: string }
  googleAPIKey?: string
  systemVoice?: Partial<SystemVoiceConfig>
}

export interface MergedTTSConfig {
  tts: TTSConfig
  problems: string[]
}

// tts.providers and tts.systemVoice. Before version 6.2 the built-in providers were googleTTS, xaiTTS and openrouterTTS
// in tts.providers; googleTTS, xaiTTS, googleAPIKey and systemVoice were at the top level in older files
export function mergeTTS(raw: RawTTSConfig): MergedTTSConfig {
  const providers = raw.tts?.providers ?? {}
  const conflicts: string[] = []
  // The one value the sources of a setting hold, by path. Different values are a conflict, reported by path only
  const pick = (sources: Record<string, string | undefined>) => {
    const set = Object.entries(sources).filter(([, value]) => value)
    if (new Set(set.map(([, value]) => value)).size > 1) conflicts.push(`${set.map(([path]) => path).join(' and ')} have different values`)
    return set[0]?.[1] ?? ''
  }
  const builtIn: TTSProvidersConfig = {
    'google-cloud': {
      apiKey: pick({
        'tts.providers.google-cloud.apiKey': providers['google-cloud']?.apiKey,
        'tts.providers.googleTTS.apiKey': providers.googleTTS?.apiKey,
        'googleTTS.apiKey': raw.googleTTS?.apiKey,
        googleAPIKey: raw.googleAPIKey
      })
    },
    xai: {
      apiKey: pick({
        'tts.providers.xai.apiKey': providers.xai?.apiKey,
        'tts.providers.xaiTTS.apiKey': providers.xaiTTS?.apiKey,
        'xaiTTS.apiKey': raw.xaiTTS?.apiKey
      })
    },
    openrouter: {
      apiKey: pick({
        'tts.providers.openrouter.apiKey': providers.openrouter?.apiKey,
        'tts.providers.openrouterTTS.apiKey': providers.openrouterTTS?.apiKey
      }),
      instructions: pick({
        'tts.providers.openrouter.instructions': providers.openrouter?.instructions,
        'tts.providers.openrouterTTS.instructions': providers.openrouterTTS?.instructions
      })
    }
  }
  const selfHosted = mergeSelfHosted(providers)
  const problems = selfHosted.problems
  if (conflicts.length > 0) {
    problems.push(`${conflicts.join('; ')}. Update config.json so each conflicting set of sources keeps only the value you want to use, then start the bot again.`)
  }
  return {
    tts: { providers: { ...builtIn, ...selfHosted.providers }, systemVoice: mergeSystemVoice(raw.tts?.systemVoice ?? raw.systemVoice) },
    problems
  }
}

const BUILT_IN_KEYS = ['google-cloud', 'xai', 'openrouter', 'googleTTS', 'xaiTTS', 'openrouterTTS']

// Every entry that is not a built-in provider's; one that is not a valid openai-speech entry is reported in problems
function mergeSelfHosted(entries: Record<string, RawProvider | null>) {
  const providers: Record<string, OpenAISpeechTTSConfig> = {}
  const problems: string[] = []
  for (const [id, entry] of Object.entries(entries)) {
    const path = `tts.providers[${JSON.stringify(id)}]`
    if (BUILT_IN_KEYS.includes(id) && entry?.type === undefined) continue
    if (BUILT_IN_KEYS.includes(id) || id === 'google-translate') {
      problems.push(`${path} is the name of a built-in provider, use another name`)
      continue
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) {
      problems.push(`${path} is not a usable provider name, use 1 to 64 letters, digits, "-" or "_"`)
      continue
    }
    if (entry?.type !== 'openai-speech') {
      problems.push(`${path}.type must be "openai-speech"`)
      continue
    }
    const { type, endpoint, model = '', apiKey = '', ...unknown } = entry
    // Saving would delete them, such as the key in a misspelled apiKey
    if (Object.keys(unknown).length > 0) {
      problems.push(`${path} has unknown fields: ${Object.keys(unknown).join(', ')}`)
      continue
    }
    if (typeof endpoint !== 'string' || typeof model !== 'string' || typeof apiKey !== 'string') {
      problems.push(`${path} needs an endpoint, and its endpoint, model and apiKey must be strings`)
      continue
    }
    providers[id] = { type, endpoint, model, apiKey }
  }
  return { providers, problems }
}

export function mergeSystemVoice(systemVoice: Partial<SystemVoiceConfig> | undefined): SystemVoiceConfig {
  const fallback = defaultSystemVoice()
  return {
    provider: systemVoice?.provider ? systemVoice.provider : fallback.provider,
    lang: systemVoice?.lang ? systemVoice.lang : fallback.lang,
    voice: systemVoice?.voice ? systemVoice.voice : fallback.voice
  }
}

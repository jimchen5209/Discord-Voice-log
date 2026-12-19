import { existsSync as exists, readFileSync as readFile } from 'node:fs'
import { join } from 'node:path'
import type { ILogObj, Logger } from 'tslog'
import type { MemberView } from '../Platform/Views'
import type { PluginManager } from '../Plugin/Core'
import { memberAssetDir } from './AssetPaths'
import type { AudioAsset } from './AudioAsset'
import { AudioCache } from './AudioCache'
import type { PlaybackQueue } from './PlaybackQueue'
import { GoogleCloudTTS } from './Providers/GoogleCloudTTS'
import type { TTSProvider } from './TTSProvider'

const READY_TEXT = 'VoiceLog is ready.'
const MOVED_TEXT = 'VoiceLog is moved to your channel.'

export const MEMBER_EVENTS = ['join', 'left', 'switched_out', 'switched_in', 'connection_added', 'connection_removed', 'stream_start', 'stream_end']

export interface AudioOptions {
  // Provider, language and voice for the bot's own announcements
  systemProvider: string
  systemLang: string
  systemVoice: string
}

export interface TTSRequest {
  provider: string
  text: string
  lang: string
  voice: string
}

export type TTSResult =
  | { provider: string }
  | {
      provider: string
      lang: string
      voice: string
      text: string
      error: string
    }

export type TTSObserver = (result: TTSResult) => void

// Contents of <scope dir>/<id>.json (see AssetPaths): provider / lang / voice plus one text per member event
export type MemberConfig = Record<string, unknown>

// Entry point of the audio module: decide which audio file represents an announcement, then queue it.
// Providers are injected by id; GoogleCloudTTS is imported only for its no-wav-fallback rule.
export class Audio {
  private providers: Map<string, TTSProvider>
  private pluginManager: PluginManager
  private options: AudioOptions
  private cache: AudioCache
  private logger: Logger<ILogObj>

  constructor(providers: Map<string, TTSProvider>, pluginManager: PluginManager, logger: Logger<ILogObj>, options: AudioOptions, cache = new AudioCache({ logger })) {
    this.providers = providers
    this.pluginManager = pluginManager
    this.logger = logger.getSubLogger({ name: 'Audio' })
    this.options = options
    this.cache = cache
  }

  public providerIds(): string[] {
    return [...this.providers.keys()]
  }

  // Why the provider cannot be selected, or undefined when it can
  public unavailableReason(providerId: string): string | undefined {
    const provider = this.providers.get(providerId)
    if (!provider) return `Unknown TTS provider: ${providerId} (available: ${this.providerIds().join(', ')})`
    return provider.unavailableReason()
  }

  public evictCache() {
    return this.cache.evict()
  }

  // Same rule as eviction: *.tmp and in-flight files are never deleted
  public isCacheFileRemovable(path: string) {
    return this.cache.isEvictable(path)
  }

  // Returns the cached file path for the request, or null on failure
  public async synthesize(request: TTSRequest): Promise<string | null> {
    const provider = this.provider(request.provider)
    const result = await this.cache.getOrCreate(provider, request.text, request.lang, provider.usesVoice ? request.voice : '')
    return result.ok ? result.path : null
  }

  public systemVoice() {
    return { provider: this.options.systemProvider, lang: this.options.systemLang, voice: this.options.systemVoice }
  }

  public systemRequests(): TTSRequest[] {
    return [this.systemRequest(MOVED_TEXT), this.systemRequest(READY_TEXT)]
  }

  // undefined (with an error log) when the file does not name a usable provider
  public readMemberConfig(path: string): MemberConfig | undefined {
    const config: unknown = JSON.parse(readFile(path, { encoding: 'utf-8' }))
    if (typeof config !== 'object' || config === null || Array.isArray(config) || typeof (config as MemberConfig).provider !== 'string') {
      this.logger.error(`Skipping ${path}: unsupported format (expected an object with "provider"), fix the file or set it again`)
      return undefined
    }
    const provider = (config as MemberConfig).provider as string
    if (!this.providers.has(provider)) {
      this.logger.error(`Skipping ${path}: unknown TTS provider "${provider}" (available: ${this.providerIds().join(', ')}), fix the file or set it again`)
      return undefined
    }
    return config as MemberConfig
  }

  public memberRequest(config: MemberConfig, type: string): TTSRequest | undefined {
    const text = config[type] as string
    const lang = config.lang as string
    if (!lang || !text) return undefined
    const provider = this.provider(config.provider as string)
    return { provider: provider.id, text, lang, voice: provider.usesVoice ? ((config.voice as string | undefined) ?? '') : '' }
  }

  public announceReady(queue: PlaybackQueue, onResult?: TTSObserver) {
    return this.enqueue(queue, this.tts(this.systemRequest(READY_TEXT), onResult))
  }

  public announceMoved(queue: PlaybackQueue, onResult?: TTSObserver) {
    return this.enqueue(queue, this.tts(this.systemRequest(MOVED_TEXT), onResult))
  }

  // fallback is played when the member has nothing set for type; fallbackTts is resolved only when neither yields an asset
  public announceMember(queue: PlaybackQueue, member: MemberView, type: string, fallback?: string, fallbackTts?: () => TTSRequest | undefined, onResult?: TTSObserver) {
    return this.enqueue(
      queue,
      this.resolveMember(member, type, onResult)
        .then((asset) => asset ?? (fallback ? this.resolveMember(member, fallback, onResult) : undefined))
        .then((asset) => {
          if (asset) return asset
          const request = fallbackTts?.()
          return request ? this.tts(request, onResult) : undefined
        })
    )
  }

  public speak(queue: PlaybackQueue, request: TTSRequest, onResult?: TTSObserver) {
    return this.enqueue(queue, this.tts(request, onResult))
  }

  private provider(id: string): TTSProvider {
    const provider = this.providers.get(id)
    if (!provider) throw new Error(`Unknown TTS provider: ${id}`)
    return provider
  }

  private systemRequest(text: string): TTSRequest {
    return { provider: this.options.systemProvider, text, lang: this.options.systemLang, voice: this.options.systemVoice }
  }

  public async tts(request: TTSRequest, onResult?: TTSObserver): Promise<AudioAsset | undefined> {
    const provider = this.provider(request.provider)
    const voice = provider.usesVoice ? request.voice : ''
    const result = await this.cache.getOrCreate(provider, request.text, request.lang, voice)
    if (result.ok) {
      // Cache hits never call the provider, so only a live synthesis resets a provider's error state
      if (!result.fromCache) onResult?.({ provider: provider.id })
      return { path: result.path, format: provider.format }
    }
    if (result.error) onResult?.({ provider: provider.id, lang: request.lang, voice, text: request.text, error: result.error })
    return undefined
  }

  // Priority: plugin overwrite, <dir>/<id>.json TTS, <dir>/<id>_<type>.wav, where dir is the member's scope directory
  private async resolveMember(member: MemberView, type: string, onResult?: TTSObserver): Promise<AudioAsset | undefined> {
    for (const voice of this.pluginManager.voiceOverwrites) {
      const overwrittenFile = await voice.playVoice(member, type)
      if (overwrittenFile) return overwrittenFile
    }

    const dir = memberAssetDir(member.scope)
    const wav = join(dir, `${member.userId}_${type}.wav`)
    const wavAsset = (): AudioAsset | undefined => (exists(wav) ? { path: wav, format: undefined } : undefined)

    const json = join(dir, `${member.userId}.json`)
    if (!exists(json)) return wavAsset()

    const config = this.readMemberConfig(json)
    const request = config && this.memberRequest(config, type)
    if (!request) return wavAsset()
    // Google Cloud-only rule kept from before: its member TTS never falls back to the wav file
    if (request.provider === GoogleCloudTTS.id) return await this.tts(request, onResult)
    return (await this.tts(request, onResult)) ?? wavAsset()
  }

  // Callers fire and forget, so this never rejects: a failure is logged and nothing is played
  private async enqueue(queue: PlaybackQueue, pending: Promise<AudioAsset | undefined>) {
    try {
      const asset = await pending
      if (asset) queue.enqueue(asset)
    } catch (error) {
      this.logger.error('Failed to prepare audio:', error)
    }
  }
}

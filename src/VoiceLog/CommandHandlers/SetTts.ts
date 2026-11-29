import type { IVoiceMessageTTS } from '../../Db/ServerConfig'
import { type CommandRequest, TTS_OPTION, TTS_OPTION_NAMES } from '../../Platform/Command'
import { genErrorMessage, genTTSSuccessMessage } from '../Embeds'
import { beginCommand, type CommandDeps, requireVoice } from './Guard'

// Options of voice.tts and voice.fallback.set as a partial config; undefined after replying with the error
export async function parseTtsOptions(
  deps: CommandDeps,
  request: CommandRequest,
  options: Partial<Record<string, unknown>>,
  command: string
): Promise<Partial<IVoiceMessageTTS> | undefined> {
  // A client with the old command definition still sends `type` (now `provider`); refuse instead of a false success
  const unknown = Object.keys(options).filter((key) => !TTS_OPTION_NAMES.includes(key))
  if (unknown.length > 0) {
    await request.reply.send(
      [
        genErrorMessage(`Unknown option: ${unknown.map((key) => `\`${key}\``).join(', ')}\nRestart Discord if your client shows outdated options for \`${command}\`.`, [
          { name: 'Options', value: TTS_OPTION_NAMES.map((key) => `\`${key}\``).join(', ') }
        ])
      ],
      { private: true }
    )
    return
  }

  const ttsConfig: Partial<IVoiceMessageTTS> = {}
  const enabled = options[TTS_OPTION.enabled]
  const provider = options[TTS_OPTION.provider]
  const messageLang = options[TTS_OPTION.messageLang]
  const voiceLang = options[TTS_OPTION.voiceLang]
  const voiceName = options[TTS_OPTION.voiceName]
  if (typeof enabled === 'boolean') ttsConfig.enabled = enabled
  if (typeof provider === 'string') {
    const providers = deps.audio.providerIds()
    if (!providers.includes(provider)) {
      await request.reply.send(
        [genErrorMessage(`Unknown ${TTS_OPTION.provider}: \`${provider}\``, [{ name: 'TTS providers', value: providers.map((id) => `\`${id}\``).join(', ') || '-' }])],
        { private: true }
      )
      return
    }
    const reason = deps.audio.unavailableReason(provider)
    if (reason) {
      // The reason can name config keys, so it only goes to the log
      deps.logger.warn(`Guild ${request.guild.guildId} cannot use TTS provider "${provider}" for ${command}: ${reason}`)
      await request.reply.send([genErrorMessage(`TTS provider \`${provider}\` is currently unavailable.`)], { private: true })
      return
    }
    ttsConfig.provider = provider
  }
  if (typeof messageLang === 'string') {
    if (!deps.lang.isExist(messageLang)) {
      const langs = deps.lang
        .entries()
        .map(([id, value]) => `\`${id}\` ${value.displayName}`)
        .join('\n')
      await request.reply.send([genErrorMessage(`Unknown ${TTS_OPTION.messageLang}: \`${messageLang}\``, [{ name: 'Languages', value: langs || '-' }])], { private: true })
      return
    }
    ttsConfig.messageLang = messageLang
  }
  if (typeof voiceLang === 'string') ttsConfig.voiceLang = voiceLang
  if (typeof voiceName === 'string') ttsConfig.voiceName = voiceName
  return ttsConfig
}

export async function commandSetTTS(deps: CommandDeps, request: CommandRequest) {
  const begun = await beginCommand(deps, request, 'manageMessages')
  if (!begun) return
  if (!(await requireVoice(deps, request))) return
  const { data } = begun

  const options = request.options as Partial<Record<string, unknown>> | undefined
  if (!options) {
    await request.reply.send([genErrorMessage('Please provide at least one option to change.')], { private: true })
    return
  }
  const ttsConfig = await parseTtsOptions(deps, request, options, '/voice tts')
  if (!ttsConfig) return

  try {
    const updated = await deps.voiceLog.text.setVoiceMessageTTS(request.guild, ttsConfig)
    await request.reply.send([genTTSSuccessMessage(deps.lang, deps.lang.get(data.lang).display.config.tts_success, updated, data.lang)])
  } catch (error) {
    deps.logger.error('Failed to update TTS config', error)
    await request.reply.send([genErrorMessage(deps.lang.get(data.lang).display.config.error)], { private: true })
  }
}

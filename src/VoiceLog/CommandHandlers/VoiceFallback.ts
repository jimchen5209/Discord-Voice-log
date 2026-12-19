import { vsprintf } from 'sprintf-js'
import type { IVoiceFallbackTTS } from '../../Db/ServerConfig'
import type { CommandRequest } from '../../Platform/Command'
import { genErrorMessage, genTTSSuccessMessage } from '../Embeds'
import { beginCommand, type CommandDeps, requireVoice } from './Guard'
import { parseTtsOptions } from './SetTts'

export const DEFAULT_FALLBACK_MESSAGE_LANG = 'en_US'

function displayFallbackConfig(deps: CommandDeps, config: IVoiceFallbackTTS, lang: string): IVoiceFallbackTTS {
  const system = deps.audio.systemVoice()
  const defaultFmt = deps.lang.get(lang).display.config.fallback_default
  const withDefault = (value: string, fallback: string) => value || vsprintf(defaultFmt, [fallback])
  return {
    enabled: config.enabled,
    messageLang: withDefault(config.messageLang, DEFAULT_FALLBACK_MESSAGE_LANG),
    provider: withDefault(config.provider, system.provider),
    voiceLang: withDefault(config.voiceLang, system.lang),
    voiceName: withDefault(config.voiceName, system.voice)
  }
}

export async function commandSetVoiceFallback(deps: CommandDeps, request: CommandRequest) {
  const begun = await beginCommand(deps, request, 'manageMessages')
  if (!begun) return
  if (!(await requireVoice(deps, request))) return
  const { data } = begun

  const options = request.options as Partial<Record<string, unknown>> | undefined
  if (!options || Object.keys(options).length === 0) {
    await request.reply.send([
      genTTSSuccessMessage(deps.lang, deps.lang.get(data.lang).display.config.fallback_current, displayFallbackConfig(deps, data.voiceFallback, data.lang), data.lang)
    ])
    return
  }

  const fallbackConfig = await parseTtsOptions(deps, request, options, '/voice fallback')
  if (!fallbackConfig) return

  try {
    const updated = await deps.voiceLog.text.setVoiceFallback(request.guild, fallbackConfig)
    await request.reply.send([
      genTTSSuccessMessage(deps.lang, deps.lang.get(data.lang).display.config.fallback_success, displayFallbackConfig(deps, updated, data.lang), data.lang)
    ])
  } catch (error) {
    deps.logger.error('Failed to update voice fallback config', error)
    await request.reply.send([genErrorMessage(deps.lang.get(data.lang).display.config.error)], { private: true })
  }
}

export async function commandResetVoiceFallback(deps: CommandDeps, request: CommandRequest) {
  const begun = await beginCommand(deps, request, 'manageMessages')
  if (!begun) return
  if (!(await requireVoice(deps, request))) return
  const { data } = begun

  try {
    const updated = await deps.voiceLog.text.setVoiceFallback(request.guild, {
      messageLang: '',
      provider: '',
      voiceLang: '',
      voiceName: ''
    })
    await request.reply.send([genTTSSuccessMessage(deps.lang, deps.lang.get(data.lang).display.config.fallback_reset, displayFallbackConfig(deps, updated, data.lang), data.lang)])
  } catch (error) {
    deps.logger.error('Failed to reset voice fallback config', error)
    await request.reply.send([genErrorMessage(deps.lang.get(data.lang).display.config.error)], { private: true })
  }
}

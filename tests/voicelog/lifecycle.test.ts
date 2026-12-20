import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { TTSRequest } from '../../src/Audio/Audio'
import type { TTSProvider } from '../../src/Audio/TTSProvider'
import type { IServerConfig } from '../../src/Db/ServerConfig'
import { DISCORD_SCOPE } from '../../src/Discord/Mapping'
import type { Embed } from '../../src/Platform/Embed'
import type { GuildKey } from '../../src/Platform/Scope'
import type { ChannelView, MemberView, MessageView } from '../../src/Platform/Views'
import { makeServerConfig, withCwd, withTempDir } from '../helpers'
import { makeVoiceLogHarness } from './harness'

const GUILD: GuildKey = { ...DISCORD_SCOPE, guildId: 'g-life' }

function makeLifecycleHarness(options: { config?: IServerConfig; activeChannels?: { guildId: string; channelId: string }[]; voiceAvailable?: boolean; cacheDir: string }) {
  const spoken: TTSRequest[] = []
  const provider: TTSProvider = {
    id: 'mock-tts',
    format: 'pcm',
    usesVoice: true,
    unavailableReason: () => undefined,
    synthesize: async (text, lang, voice) => {
      spoken.push({ provider: 'mock-tts', text, lang, voice })
      return { ok: true, audio: new Uint8Array([1, 2, 3, 4]) }
    }
  }
  const cfg = options.config ?? makeServerConfig(GUILD.guildId)
  const h = makeVoiceLogHarness({
    configs: new Map([[GUILD.guildId, cfg]]),
    providers: [provider],
    systemVoice: { systemProvider: 'mock-tts', systemLang: 'en-US', systemVoice: 'v1' },
    voiceAvailable: options.voiceAvailable,
    activeChannels: options.activeChannels,
    selfUserId: 'bot-self',
    cacheDir: options.cacheDir
  })
  return { ...h, cfg, spoken }
}

describe('VoiceLog lifecycle and event dispatch', () => {
  it('start() creates asset directory, reconnects persisted active voice channels, and end() tears down sessions', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      const h = makeLifecycleHarness({
        cacheDir,
        activeChannels: [{ guildId: GUILD.guildId, channelId: 'vc-1' }]
      })
      const noVoice = makeLifecycleHarness({
        cacheDir,
        voiceAvailable: false,
        activeChannels: [{ guildId: GUILD.guildId, channelId: 'vc-2' }]
      })

      await withCwd(tempDir, async () => {
        await h.voiceLog.start()
        assert.equal(existsSync(join(tempDir, 'assets', 'discord')), true)
        assert.ok(h.voiceLog.voice.voiceIn(GUILD, 'vc-1'))

        await h.voiceLog.end()
        assert.equal(h.voiceLog.voice.voiceIn(GUILD, 'vc-1'), undefined)
        assert.deepEqual(h.destroyed, ['vc-1'])

        // When voice is unavailable, start() creates asset dir and skips reconnect cleanly
        await noVoice.voiceLog.start()
        assert.equal(noVoice.voiceLog.voice.available, false)
      })
    })
  })

  it('onVoicePresence dispatches join, leave, switch, connection_added/removed, and bot self-move', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      const cfg = makeServerConfig(GUILD.guildId, {
        voiceFallback: { enabled: true, messageLang: 'en_US', provider: 'mock-tts', voiceLang: 'en-US', voiceName: 'v1' }
      })
      const h = makeLifecycleHarness({ cacheDir, config: cfg })

      await withCwd(tempDir, async () => {
        await h.voiceLog.voice.join(GUILD, 'vc-1', true)

        const member: MemberView = { scope: GUILD, userId: 'u1', username: 'alice', displayName: 'Alice' }
        const ch1: ChannelView = { scope: GUILD, channelId: 'vc-1', name: 'Room 1' }
        const ch2: ChannelView = { scope: GUILD, channelId: 'vc-2', name: 'Room 2' }

        // Join, switch, leave, multi-connection added, and multi-connection removed
        h.emitPresence({ member, guildName: 'G', entered: ch1 })
        h.emitPresence({ member, guildName: 'G', left: ch1, entered: ch2 })
        h.emitPresence({ member, guildName: 'G', left: ch1 })
        h.emitPresence({ member, guildName: 'G', entered: ch1, connection: { id: 'c2', mobile: true, othersInEntered: true } })
        h.emitPresence({ member, guildName: 'G', left: ch1, connection: { id: 'c2', mobile: true, othersInLeft: true } })
        await h.flushQueue()

        assert.equal(h.sent.length, 5)
        assert.equal(h.sent[0].embeds[0].color, 4289797) // join
        assert.equal(h.sent[1].embeds[0].color, 10448150) // move
        assert.equal(h.sent[2].embeds[0].color, 8454161) // leave
        assert.equal(h.sent[3].embeds[0].color, 4289797) // connection_added
        assert.equal(h.sent[4].embeds[0].color, 8454161) // connection_removed
        assert.deepEqual(
          h.spoken.map((req) => req.text),
          ['Alice joined the channel.', 'Alice switched out of the channel.', 'Alice left the channel.', 'Alice opened another connection.', 'Alice closed one connection.']
        )

        // Bot itself moved by moderator -> removes old channel and marks new channel asleep
        const botMember: MemberView = { scope: GUILD, userId: 'bot-self', username: 'bot', displayName: 'Bot' }
        h.emitPresence({ member: botMember, guildName: 'G', left: ch1, entered: ch2 })
        await h.flushQueue()
        assert.equal(h.dbCalls.includes('remove:vc-1'), true)
        assert.equal(h.dbCalls.includes('set:vc-2:false'), true)
        assert.equal(h.sent.length, 5)
      })
    })
  })

  it('onMessage suppresses repeated speaker prefix within 5s, resets on voice event, and reports unknown provider', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      const cfg = makeServerConfig(GUILD.guildId, {
        voiceMessageTTS: { enabled: true, messageLang: 'en_US', provider: 'mock-tts', voiceLang: 'en-US', voiceName: 'v1' }
      })
      const h = makeLifecycleHarness({ cacheDir, config: cfg })

      await withCwd(tempDir, async () => {
        await h.voiceLog.voice.join(GUILD, 'vc-1', true)

        const baseMsg = (content: string, timestamp: number, authorId = 'u1', authorName = 'Alice'): MessageView => ({
          scope: GUILD,
          channelId: 'vc-1',
          authorId,
          authorName,
          fromSelf: false,
          timestamp,
          content,
          hasPoll: false,
          attachmentCount: 0,
          stickerNames: [],
          forwarded: [],
          channelMentions: [],
          roleMentions: [],
          userMentions: []
        })

        // First message includes author name; second within 5s is continuous (no author prefix)
        await h.emitMessage(baseMsg('first hello', 10_000))
        await h.emitMessage(baseMsg('second line', 12_000))
        // Empty message from self is skipped
        await h.emitMessage({ ...baseMsg('ignored', 12_500), fromSelf: true })
        await h.flushQueue()

        assert.equal(h.spoken.length, 2)
        assert.match(h.spoken[0].text, /Alice/)
        assert.equal(h.spoken[1].text, 'second line')

        // Voice stream event resets continuous speaker -> next message within 5s includes author name again
        h.emitStream({
          member: { scope: GUILD, userId: 'u2', username: 'bob', displayName: 'Bob' },
          guildName: 'G',
          channel: { scope: GUILD, channelId: 'vc-1', name: 'Room 1' },
          streaming: true
        })
        await h.emitMessage(baseMsg('after stream', 13_000))
        await h.flushQueue()
        assert.equal(h.spoken.length, 3)
        assert.match(h.spoken[2].text, /Alice/)

        // Unknown TTS provider reports error embed via ttsObserver
        cfg.voiceMessageTTS.provider = 'missing-provider'
        await h.emitMessage(baseMsg('should fail', 20_000))
        await h.flushQueue()
        const errorEmbed = h.sent.at(-1)?.embeds[0]
        assert.equal(errorEmbed?.title, 'Error')
        assert.match(errorEmbed?.description ?? '', /Unknown TTS provider: missing-provider/)

        // Command callback wired in constructor routes log.unset cleanly
        const replies: Embed[][] = []
        await h.emitCommand({
          name: 'log.unset',
          guild: GUILD,
          channelId: 'log-ch',
          operator: { scope: GUILD, userId: 'u1', username: 'alice', displayName: 'Alice' },
          access: { manageMessages: true, botAdmin: false },
          options: undefined,
          operatorVoiceChannels: () => [],
          reply: {
            async send(embeds) {
              replies.push(embeds)
              return { edit: async () => undefined }
            }
          }
        })
        assert.equal(replies[0]?.[0]?.title, 'Success')
        assert.equal(cfg.channelID, '')
      })
    })
  })
})

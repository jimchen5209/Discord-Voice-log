import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { memberAssetDir, memberConfigFiles, unreadAssetFiles } from '../../src/Audio/AssetPaths'
import type { TTSRequest } from '../../src/Audio/Audio'
import type { TTSProvider } from '../../src/Audio/TTSProvider'
import { DISCORD_SCOPE } from '../../src/Discord/Mapping'
import type { GuildKey } from '../../src/Platform/Scope'
import type { ChannelView, MemberView, MessageView } from '../../src/Platform/Views'
import { Lang } from '../../src/Shared/Lang'
import { genVoiceLogEmbed } from '../../src/VoiceLog/Embeds'
import { parseMessage } from '../../src/VoiceLog/MessageText'
import { VoiceLogSetStatus } from '../../src/VoiceLog/Text'
import { makeServerConfig, silentLogger, withCwd, withTempDir } from '../helpers'
import { makeVoiceLogHarness as makeHarness } from './harness'

const GUILD_A: GuildKey = { ...DISCORD_SCOPE, guildId: 'guild-a' }
const GUILD_B: GuildKey = { ...DISCORD_SCOPE, guildId: 'guild-b' }

describe('VoiceLog TTS Error Deduplication (#554)', () => {
  it('deduplicates consecutive identical errors per (channel, provider), isolates channels/providers, and resets on live success', () => {
    const { voiceLog, sent } = makeHarness({})
    const obsCh1 = voiceLog.ttsObserver(GUILD_A, 'vc-1')
    const obsCh2 = voiceLog.ttsObserver(GUILD_A, 'vc-2')

    // First error sends embed with Provider, Lang, Voice, Text fields
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Hello world', error: '401: bad key <redacted>' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].channel.channelId, 'vc-1')
    assert.equal(sent[0].embeds[0].title, 'Error')
    assert.equal(sent[0].embeds[0].description, '401: bad key <redacted>')
    assert.deepEqual(sent[0].embeds[0].fields, [
      { name: 'Provider', value: 'openrouter' },
      { name: 'Lang', value: 'en-US' },
      { name: 'Voice', value: 'alloy@m' },
      { name: 'Text', value: 'Hello world' }
    ])

    // Identical error on same (channel, provider) is suppressed
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Second text', error: '401: bad key <redacted>' })
    assert.equal(sent.length, 1)

    // Different error message on same (channel, provider) sends
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Third', error: '429: rate limited' })
    assert.equal(sent.length, 2)

    // Different provider on same channel sends
    obsCh1({ provider: 'xai', lang: '', voice: '', text: 'x'.repeat(505), error: '429: rate limited' })
    assert.equal(sent.length, 3)
    assert.deepEqual(sent[2].embeds[0].fields, [
      { name: 'Provider', value: 'xai' },
      { name: 'Lang', value: '-' },
      { name: 'Voice', value: '-' },
      { name: 'Text', value: `${'x'.repeat(500)}…` }
    ])

    // Different channel with same provider & error sends
    obsCh2({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Other channel', error: '429: rate limited' })
    assert.equal(sent.length, 4)
    assert.equal(sent[3].channel.channelId, 'vc-2')

    // Live success on (vc-1, openrouter) resets dedup state for that pair only
    obsCh1({ provider: 'openrouter' })
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Recurred', error: '429: rate limited' })
    assert.equal(sent.length, 5)
    // vc-2 was not reset, so repeating the same error there is still suppressed
    obsCh2({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Still suppressed', error: '429: rate limited' })
    assert.equal(sent.length, 5)
  })
})

describe('Stream Notifications, Voice Fallback, AssetPaths, MessageText & VoiceLogText (#549)', () => {
  it('generates stream_start / stream_end embeds and announces stream changes with _stream_start.wav / _stream_end.wav', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      mkdirSync(join(tempDir, 'assets', 'discord'), { recursive: true })
      writeFileSync(join(tempDir, 'assets', 'discord', 'u1_stream_start.wav'), 'RIFF')
      writeFileSync(join(tempDir, 'assets', 'discord', 'u1_stream_end.wav'), 'RIFF')

      const harness = makeHarness({ configs: new Map([[GUILD_A.guildId, makeServerConfig(GUILD_A.guildId)]]), cacheDir })
      const member: MemberView = { scope: GUILD_A, userId: 'u1', username: 'alice', displayName: 'Alice' }
      const channel: ChannelView = { scope: GUILD_A, channelId: 'vc-1', name: 'Lounge' }

      const startEmbed = genVoiceLogEmbed(harness.lang, member, 'en_US', 'stream_start', undefined, channel, { id: 'conn-1', mobile: false })
      const endEmbed = genVoiceLogEmbed(harness.lang, member, 'en_US', 'stream_end', undefined, channel, { id: 'conn-1', mobile: true })
      assert.equal(startEmbed.color, 9520895)
      assert.match(startEmbed.description ?? '', /Lounge/)
      assert.match(startEmbed.footer?.text ?? '', /conn-1/)
      assert.equal(endEmbed.color, 7232394)
      assert.match(endEmbed.description ?? '', /Lounge/)

      await withCwd(tempDir, async () => {
        await harness.voiceLog.voice.join(GUILD_A, 'vc-1')
        harness.emitStream({ member, guildName: 'Guild A', channel, streaming: true })
        harness.emitStream({ member, guildName: 'Guild A', channel, streaming: false })
        await harness.flushQueue()

        assert.equal(harness.sent.length, 2)
        assert.equal(harness.sent[0].embeds[0].color, 9520895)
        assert.equal(harness.sent[1].embeds[0].color, 7232394)
        const session = harness.sessions.get(`${GUILD_A.guildId}:vc-1`)
        assert.ok(session)
        assert.equal(session.enqueued.length, 2)
        assert.match(session.enqueued[0].path, /u1_stream_start\.wav$/)
        assert.match(session.enqueued[1].path, /u1_stream_end\.wav$/)
      })
    })
  })

  it('resolves empty voiceFallback fields from systemVoice and en_US, and deduplicates unavailable provider warnings per guild', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })

      const synthCalls: TTSRequest[] = []
      let unavailable: string | undefined
      const sysProvider: TTSProvider = {
        id: 'sys-tts',
        format: 'pcm',
        usesVoice: true,
        unavailableReason: () => unavailable,
        synthesize: async (text, lang, voice) => {
          synthCalls.push({ provider: 'sys-tts', text, lang, voice })
          return { ok: true, audio: new Uint8Array([1, 2, 3, 4]) }
        }
      }

      const warnings: string[] = []
      const logger = silentLogger()
      logger.attachTransport((logObj) => {
        if (logObj._meta.logLevelName === 'WARN') warnings.push(String(logObj[0]))
      })

      const cfgA = makeServerConfig(GUILD_A.guildId, {
        voiceFallback: { enabled: true, messageLang: '', provider: '', voiceLang: '', voiceName: '' }
      })
      const cfgB = makeServerConfig(GUILD_B.guildId, {
        voiceFallback: { enabled: true, messageLang: '', provider: '', voiceLang: '', voiceName: '' }
      })

      const harness = makeHarness({
        configs: new Map([
          [GUILD_A.guildId, cfgA],
          [GUILD_B.guildId, cfgB]
        ]),
        providers: [sysProvider],
        cacheDir,
        logger
      })

      await withCwd(tempDir, async () => {
        await harness.voiceLog.voice.join(GUILD_A, 'vc-1')
        const memberA: MemberView = { scope: GUILD_A, userId: 'u-no-asset', username: 'bob', displayName: 'Bob' }
        const chA: ChannelView = { scope: GUILD_A, channelId: 'vc-1', name: 'General' }

        // Empty fallback fields use systemVoice + en_US
        harness.emitStream({ member: memberA, guildName: 'Guild A', channel: chA, streaming: true })
        await harness.flushQueue()
        assert.equal(synthCalls.length, 1)
        assert.equal(synthCalls[0].provider, 'sys-tts')
        assert.equal(synthCalls[0].lang, 'en-US')
        assert.equal(synthCalls[0].voice, 'sys-voice')
        assert.match(synthCalls[0].text, /Bob/)

        // Make provider unavailable -> warning logged once per guild
        unavailable = 'missing apiKey'
        harness.emitStream({ member: memberA, guildName: 'Guild A', channel: chA, streaming: false })
        harness.emitStream({ member: memberA, guildName: 'Guild A', channel: chA, streaming: true })
        await harness.flushQueue()
        assert.equal(warnings.length, 1)

        // Different guild logs its own warning once
        await harness.voiceLog.voice.join(GUILD_B, 'vc-2')
        const memberB: MemberView = { scope: GUILD_B, userId: 'u2', username: 'carol', displayName: 'Carol' }
        const chB: ChannelView = { scope: GUILD_B, channelId: 'vc-2', name: 'Room' }
        harness.emitStream({ member: memberB, guildName: 'Guild B', channel: chB, streaming: true })
        await harness.flushQueue()
        assert.equal(warnings.length, 2)
      })
    })
  })

  it('resolves AssetPaths across Discord and Fluxer scopes and detects unread legacy files', async () => {
    assert.equal(memberAssetDir(DISCORD_SCOPE), join('assets', 'discord'))
    assert.equal(memberAssetDir({ platform: 'fluxer', instanceId: 'main' }), join('assets', 'fluxer', 'main'))

    await withTempDir((tempDir) => {
      mkdirSync(join(tempDir, 'assets', 'discord'), { recursive: true })
      mkdirSync(join(tempDir, 'assets', 'fluxer', 'selfhost'), { recursive: true })
      writeFileSync(join(tempDir, 'assets', 'legacy.json'), '{}')
      writeFileSync(join(tempDir, 'assets', 'legacy_join.wav'), 'RIFF')
      writeFileSync(join(tempDir, 'assets', 'readme.txt'), 'ignored')
      writeFileSync(join(tempDir, 'assets', 'discord', '100.json'), '{}')
      writeFileSync(join(tempDir, 'assets', 'fluxer', 'selfhost', '200.json'), '{}')

      return withCwd(tempDir, () => {
        assert.deepEqual(memberConfigFiles(), [join('assets', 'discord', '100.json'), join('assets', 'fluxer', 'selfhost', '200.json')])
        assert.deepEqual(unreadAssetFiles(), [join('assets', 'legacy.json'), join('assets', 'legacy_join.wav')])
      })
    })
  })

  it('MessageText.parseMessage formats text, mentions, emojis, links, attachments, stickers, polls, forwards, and stream requests', async (t) => {
    const lang = new Lang(silentLogger())
    const base: MessageView = {
      scope: GUILD_A,
      channelId: 'vc-1',
      authorId: 'u1',
      authorName: 'Alice',
      fromSelf: false,
      timestamp: 1000,
      content: 'Hi <@u2> in <#c1> for <@&r1> <:wave:123> https://www.example.com/path',
      hasPoll: false,
      attachmentCount: 0,
      stickerNames: [],
      forwarded: [],
      channelMentions: [{ id: 'c1', name: 'general' }],
      roleMentions: [{ id: 'r1', name: 'Mods' }],
      userMentions: [{ id: 'u2', name: 'Bob' }]
    }

    assert.equal(parseMessage(silentLogger(), { ...base, fromSelf: true }, false, 'en_US', lang), '')

    const parsed = parseMessage(silentLogger(), base, false, 'en_US', lang)
    assert.equal(parsed, 'Alice says: Hi @Bob in #Channel general for @Role Mods Emoji wave Link example.com')

    const adjacent = parseMessage(silentLogger(), { ...base, content: '看<#c1>找<@&r1>發<:wave:123>點https://example.com/path' }, true, 'zh_TW', lang)
    assert.equal(adjacent, '看 #頻道 general 找 @身分組 Mods 發 表情符號 wave 點 連結 example.com')

    const adjacentUser = parseMessage(silentLogger(), { ...base, content: '找<@u2>玩，<@u2>快來' }, true, 'zh_TW', lang)
    assert.equal(adjacentUser, '找 @Bob 玩， @Bob 快來')

    const repeated = parseMessage(silentLogger(), { ...base, content: '<#c1><#c1> <@&r1><@&r1>' }, true, 'en_US', lang)
    assert.equal(repeated, '#Channel general #Channel general @Role Mods @Role Mods')

    const urlStream = parseMessage(silentLogger(), { ...base, content: '看https://example.com/path', streamRequest: { name: 'Game' } }, true, 'zh_TW', lang)
    assert.equal(urlStream, '看 連結 example.com，請直播 Game。')

    // $ patterns in names must stay literal: $` and $' would insert the message around each mention
    const name = "$`$'$&$$"
    const dollar = parseMessage(
      silentLogger(),
      { ...base, content: '<@u2><@u2> <#c1> <@&r1>', userMentions: [{ id: 'u2', name }], channelMentions: [{ id: 'c1', name }], roleMentions: [{ id: 'r1', name }] },
      true,
      'en_US',
      lang
    )
    assert.equal(dollar, `@${name} @${name} #Channel ${name} @Role ${name}`)

    const legacy = parseMessage(silentLogger(), { ...base, content: '找<@!u2>和<@u2>' }, true, 'zh_TW', lang)
    assert.equal(legacy, '找 @Bob 和 @Bob')

    await t.test('keeps mention syntax in display names literal regardless of user order', () => {
      const alice = { id: '11', name: 'Alice<@!22>' }
      const bob = { id: '22', name: 'Bob' }
      for (const userMentions of [
        [alice, bob],
        [bob, alice]
      ]) {
        const message = { ...base, content: '找<@11>和<@!22>，還有<@33>', userMentions }
        assert.equal(parseMessage(silentLogger(), message, true, 'zh_TW', lang), '找 @Alice<@!22> 和 @Bob ，還有<@33>')
      }
    })

    await t.test('parses the body without interpreting markup in the author or sticker name', () => {
      const message = { ...base, authorName: 'Alice<@!u2>', stickerNames: ['cat<:wave:123>'], content: 'Hi <@u2>' }
      assert.equal(parseMessage(silentLogger(), message, false, 'en_US', lang), 'Alice<@!u2> sent Sticker cat<:wave:123>, and text content: Hi @Bob')
      assert.equal(parseMessage(silentLogger(), { ...message, stickerNames: [] }, false, 'en_US', lang), 'Alice<@!u2> says: Hi @Bob')
    })

    await t.test('resolves each forwarded message with its own mentions only', () => {
      const inner = { ...base, content: '<@u1>', userMentions: [{ id: 'u1', name: 'Carol<@!u2>' }] }
      const message = { ...base, content: '<@u2>', forwarded: [inner] }
      assert.equal(parseMessage(silentLogger(), message, false, 'en_US', lang), 'Alice sent 1 forwarded message, with content: @Carol<@!u2>, and text content: @Bob')
    })

    await t.test('does not reinterpret another token inside a resolved name', () => {
      const message = {
        ...base,
        content: '<#c1><@&r1><@!u2>',
        channelMentions: [{ id: 'c1', name: 'general<@&r1>' }],
        roleMentions: [{ id: 'r1', name: 'Mods<@u2>' }],
        userMentions: [{ id: 'u2', name: 'https://example.com/Bob' }]
      }
      assert.equal(parseMessage(silentLogger(), message, true, 'en_US', lang), '#Channel general<@&r1> @Role Mods<@u2> @https://example.com/Bob')
    })

    await t.test('keeps adjacent mentions and emoji separate from URLs with or without a path', () => {
      const message = { ...base, content: '<#c1>https://www.example.com<@u2>https://example.org/你好，世界<a:wave:123><@&r1>' }
      assert.equal(parseMessage(silentLogger(), message, true, 'zh_TW', lang), '#頻道 general 連結 example.com @Bob 連結 example.org 表情符號 wave @身分組 Mods')
    })

    await t.test('omits URL queries and fragments even without a slash after the domain', () => {
      for (const suffix of ['?view=full', '#part', '?q=中文&lang=zh#part', '/?view=full', '/path?q=one#part']) {
        const message = { ...base, content: `看https://www.example.com${suffix}<@u2><:wave:123>` }
        assert.equal(parseMessage(silentLogger(), message, true, 'zh_TW', lang), '看 連結 example.com @Bob 表情符號 wave', suffix)
      }
    })

    await t.test('keeps text after angle-bracketed URLs without requiring whitespace', () => {
      for (const suffix of ['?view=full', '#part', '', '/你好，世界', '/path?q=中文#part']) {
        const message = { ...base, content: `看<https://example.com${suffix}>就知道了` }
        assert.equal(parseMessage(silentLogger(), message, true, 'zh_TW', lang), '看 連結 example.com 就知道了', suffix)
      }
      const adjacent = { ...base, content: '<http://www.example.com><@u2><https://example.org/path><:wave:123>快看' }
      assert.equal(parseMessage(silentLogger(), adjacent, true, 'zh_TW', lang), '連結 example.com @Bob 連結 example.org 表情符號 wave 快看')
    })

    await t.test('distinguishes unnamed channels and roles from mentions missing from the message metadata', () => {
      const message = { ...base, content: '<#c1><@&r1> <#c2> <@&r2> <@!u3>', channelMentions: [{ id: 'c1' }], roleMentions: [{ id: 'r1' }] }
      assert.equal(parseMessage(silentLogger(), message, true, 'en_US', lang), '#Unknown channel @Unknown role <#c2> <@&r2> <@!u3>')
    })

    const emojiStream = parseMessage(silentLogger(), { ...base, content: '<:wave:123>', streamRequest: { name: 'Game' } }, false, 'en_US', lang)
    assert.equal(emojiStream, 'Alice says: Emoji wave, please stream Game.')

    const continuous = parseMessage(silentLogger(), { ...base, content: 'second line' }, true, 'en_US', lang)
    assert.equal(continuous, 'second line')

    const rich = parseMessage(silentLogger(), { ...base, content: 'look', attachmentCount: 2, stickerNames: ['cat'], streamRequest: { name: 'Game' } }, false, 'en_US', lang)
    assert.equal(rich, 'Alice sent 2 attachments, Sticker cat, and text content: look, please stream Game.')

    const poll = parseMessage(silentLogger(), { ...base, content: '', hasPoll: true }, false, 'en_US', lang)
    assert.match(poll, /poll/i)

    const forwarded = parseMessage(silentLogger(), { ...base, content: '', forwarded: [{ ...base, content: 'inner text', forwarded: [] }] }, false, 'en_US', lang)
    assert.match(forwarded, /inner text/)
  })

  it('VoiceLogText updates channel/lang/TTS/fallback and enforces embed permissions; VoiceLogVoice autoLeaveChannel sleeps on 0 humans', async (t) => {
    await t.test('VoiceLogText enforces permissions and updates config', async () => {
      const noPerm = makeHarness({ canSendEmbeds: false })
      await assert.rejects(() => noPerm.voiceLog.text.setVoiceLog(GUILD_A, 'ch-1'), /Not enough permissions/)

      const harness = makeHarness({})
      assert.equal(await harness.voiceLog.text.setVoiceLog(GUILD_A, 'ch-1', 'en_US'), VoiceLogSetStatus.ChannelSuccess)
      assert.equal(await harness.voiceLog.text.setVoiceLog(GUILD_A, 'ch-1', 'en_US'), VoiceLogSetStatus.NotChanged)
      assert.equal(await harness.voiceLog.text.setVoiceLog(GUILD_A, 'ch-2', 'no_SUCH'), VoiceLogSetStatus.ChannelSuccessMissingLang)
      assert.equal(await harness.voiceLog.text.setLang(GUILD_A, 'zh_TW'), VoiceLogSetStatus.LangSuccess)
      const tts = await harness.voiceLog.text.setVoiceMessageTTS(GUILD_A, { enabled: true })
      assert.equal(tts.enabled, true)
      const fb = await harness.voiceLog.text.setVoiceFallback(GUILD_A, { enabled: true, voiceName: 'v1' })
      assert.equal(fb.enabled, true)
      assert.equal(fb.voiceName, 'v1')
      await harness.voiceLog.text.unsetVoiceLog(GUILD_A)
      assert.equal(harness.configs.get(GUILD_A.guildId)?.channelID, '')
    })

    await t.test('VoiceLogVoice autoLeaveChannel sleeps on 0 humans, keeps active on >0, and skips unknown', async () => {
      const humanCounts = new Map<string, number | undefined>([
        ['vc-empty', 0],
        ['vc-unknown', undefined],
        ['vc-active', 2]
      ])
      const harness = makeHarness({ humanCounts })

      await harness.voiceLog.voice.join(GUILD_A, 'vc-empty', true)
      assert.ok(harness.voiceLog.voice.voiceIn(GUILD_A, 'vc-empty'))
      assert.equal(harness.savedVoiceChannels.get(GUILD_A.guildId)?.get('vc-empty'), true)
      const afterEmpty = await harness.voiceLog.voice.autoLeaveChannel({ scope: GUILD_A, channelId: 'vc-empty', name: 'Empty' }, undefined, GUILD_A)
      assert.deepEqual(afterEmpty, [])
      assert.equal(harness.voiceLog.voice.voiceIn(GUILD_A, 'vc-empty'), undefined)
      assert.equal(harness.savedVoiceChannels.get(GUILD_A.guildId)?.get('vc-empty'), false)

      await harness.voiceLog.voice.join(GUILD_A, 'vc-active', true)
      const afterActive = await harness.voiceLog.voice.autoLeaveChannel(undefined, { scope: GUILD_A, channelId: 'vc-active', name: 'Active' }, GUILD_A)
      assert.deepEqual(afterActive, ['vc-active'])

      const afterUnknown = await harness.voiceLog.voice.autoLeaveChannel(undefined, { scope: GUILD_A, channelId: 'vc-unknown', name: 'Unknown' }, GUILD_A)
      assert.deepEqual(afterUnknown, [])
    })
  })
})

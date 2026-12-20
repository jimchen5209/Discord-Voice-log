import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { type Client, Member, VoiceChannel } from '@projectdysnomia/dysnomia'
import type { CommandContext, SlashCreator } from 'slash-create'
import type { Config } from '../../src/Config'
import { Command } from '../../src/Discord/Command'
import { assertDiscordToken, Discord } from '../../src/Discord/Discord'
import { LogCommand } from '../../src/Discord/SlashCommands/Log'
import { genChoice, genOptions } from '../../src/Discord/SlashCommands/options'
import { RefreshCacheCommand } from '../../src/Discord/SlashCommands/RefreshCache'
import { VoiceCommand } from '../../src/Discord/SlashCommands/Voice'
import { DiscordTextOutput } from '../../src/Discord/TextOutput'
import type { CommandName, CommandRequest } from '../../src/Platform/Command'
import type { MessageView, VoicePresenceChange, VoiceStreamChange } from '../../src/Platform/Views'
import { Lang } from '../../src/Shared/Lang'
import { silentLogger } from '../helpers'

function makeDiscordConfig(overrides: Partial<Config['platform']['discord']> = {}): Config {
  return {
    platform: {
      discord: {
        enabled: true,
        botToken: 'test-token',
        applicationID: '123456789012345678',
        publicKey: '0'.repeat(64),
        admins: ['admin-1'],
        ...overrides
      },
      fluxer: []
    }
  } as unknown as Config
}

describe('DiscordTextOutput', () => {
  it('classifies Discord API error codes on send() and checks permissions in canSendEmbeds()', async () => {
    const sent: { channelId: string; payload: unknown }[] = []
    let failWith: unknown
    let perms = new Set(['sendMessages', 'embedLinks'])

    const client = {
      user: { id: 'bot-1' },
      async createMessage(channelId: string, payload: unknown) {
        if (failWith) throw failWith
        sent.push({ channelId, payload })
      },
      getChannel(id: string) {
        if (id === 'missing') return undefined
        return {
          permissionsOf: () => ({ has: (p: string) => perms.has(p) })
        }
      }
    } as unknown as Client

    const output = new DiscordTextOutput(client, silentLogger())
    const ref = { scope: { platform: 'discord' as const, instanceId: 'discord', guildId: 'g1' }, channelId: 'ch-1' }

    assert.deepEqual(await output.send(ref, [{ title: 'ok' }]), { ok: true })
    assert.equal(sent.length, 1)

    failWith = { code: 50001 }
    assert.deepEqual(await output.send(ref, [{ title: 'x' }]), { ok: false, reason: 'forbidden' })

    failWith = { code: 50013 }
    assert.deepEqual(await output.send(ref, [{ title: 'x' }]), { ok: false, reason: 'forbidden' })

    failWith = { code: 10003 }
    assert.deepEqual(await output.send(ref, [{ title: 'x' }]), { ok: false, reason: 'not_found' })

    failWith = new Error('network')
    assert.deepEqual(await output.send(ref, [{ title: 'x' }]), { ok: false, reason: 'error' })

    assert.equal(output.canSendEmbeds(ref), true)
    assert.equal(output.canSendEmbeds({ ...ref, channelId: 'missing' }), false)
    perms = new Set(['sendMessages'])
    assert.equal(output.canSendEmbeds(ref), false)
  })
})

describe('Discord Command & SlashCommands', () => {
  it('dispatches CommandContext to CommandRequest, wires reply/editOriginal, and refreshes guild commands', async () => {
    const client = Object.assign(new EventEmitter(), {
      user: { id: 'bot-1', username: 'Bot' },
      getRESTGuildMember: async (guildId: string, memberId: string) => {
        if (memberId === 'missing') return null
        return {
          id: memberId,
          username: 'alice',
          nick: 'Ali',
          avatarURL: 'https://cdn.example/a.png',
          guild: { id: guildId },
          voiceState: { channelID: 'vc-9' },
          permissions: { has: (perm: string) => perm === 'manageMessages' }
        }
      },
      getRESTGuilds: async () => [{ id: 'g1' }, { id: 'g2' }]
    })

    const cmd = new Command({ client, logger: silentLogger() } as unknown as Discord, makeDiscordConfig())
    const received: CommandRequest[] = []

    const ctxSent: unknown[] = []
    const ctxEdited: unknown[] = []
    const makeCtx = (overrides: Partial<CommandContext> = {}): CommandContext =>
      ({
        guildID: 'g1',
        channelID: 'ch-1',
        member: { id: 'admin-1' },
        send: async (body: unknown) => {
          ctxSent.push(body)
        },
        editOriginal: async (body: unknown) => {
          ctxEdited.push(body)
        },
        ...overrides
      }) as unknown as CommandContext

    // No handler set -> ignored safely
    await cmd.dispatch('voice.join', makeCtx())
    assert.equal(received.length, 0)

    cmd.setHandler(async (req) => {
      received.push(req)
      const handle = await req.reply.send([{ title: 'First' }], { private: true })
      await handle.edit([{ title: 'Edited' }])
    })

    // Missing guildID, member, or REST member -> ignored safely
    await cmd.dispatch('voice.join', makeCtx({ guildID: undefined }))
    await cmd.dispatch('voice.join', makeCtx({ member: undefined }))
    await cmd.dispatch('voice.join', makeCtx({ member: { id: 'missing' } as CommandContext['member'] }))
    assert.equal(received.length, 0)

    // Happy path dispatch
    await cmd.dispatch('voice.tts', makeCtx(), { enabled: true })
    assert.equal(received.length, 1)
    assert.equal(received[0].name, 'voice.tts')
    assert.deepEqual(received[0].options, { enabled: true })
    assert.equal(received[0].access.botAdmin, true)
    assert.equal(received[0].access.manageMessages, true)
    assert.deepEqual(received[0].operatorVoiceChannels(), ['vc-9'])
    assert.equal((ctxSent[0] as { ephemeral?: boolean }).ephemeral, true)
    assert.equal(ctxEdited.length, 1)

    // refreshCommands registers factories and syncs once; register() afterwards throws
    const creator = (cmd as unknown as { creator: SlashCreator }).creator
    let syncCalls = 0
    let registeredCount = 0
    creator.registerCommands = (list) => {
      registeredCount = Array.isArray(list) ? list.length : 0
      return []
    }
    creator.syncCommands = async () => {
      syncCalls++
    }

    const lang = new Lang(silentLogger())
    cmd.register((c) => new RefreshCacheCommand(c, cmd))
    cmd.refreshCommands()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(registeredCount, 1)
    assert.equal(syncCalls, 1)
    assert.deepEqual(creator.client.guildIDs, ['g1', 'g2'])
    // Second refreshCommands is a no-op; late register() throws
    cmd.refreshCommands()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(syncCalls, 1)
    assert.throws(() => cmd.register((c) => new LogCommand(c, cmd, lang)), /after commands were refreshed/)
  })

  it('VoiceCommand, LogCommand, RefreshCacheCommand, and options builders forward every subcommand accurately', async () => {
    const lang = new Lang(silentLogger())
    const choices = genChoice(lang)
    assert.equal(
      choices.some((c) => c.value === 'en_US'),
      true
    )
    const opts = genOptions(lang, true)
    assert.equal(opts[0].name, 'language')
    assert.equal(opts[0].required, true)

    const dispatched: { name: CommandName; options?: Record<string, unknown> }[] = []
    const fakeCommand = {
      dispatch(name: CommandName, _ctx: CommandContext, options?: Record<string, unknown>) {
        dispatched.push({ name, options })
      }
    } as unknown as Command
    const fakeCreator = { client: { guildIDs: ['g1'] } } as unknown as SlashCreator

    const voiceCmd = new VoiceCommand(fakeCreator, fakeCommand, lang, ['google-translate', 'xai'])
    const logCmd = new LogCommand(fakeCreator, fakeCommand, lang)
    const refreshCmd = new RefreshCacheCommand(fakeCreator, fakeCommand)

    await voiceCmd.run({ options: { join: {} } } as unknown as CommandContext)
    await voiceCmd.run({ options: { leave: {} } } as unknown as CommandContext)
    await voiceCmd.run({ options: { tts: { enabled: true, provider: 'xai' } } } as unknown as CommandContext)
    await voiceCmd.run({ options: { fallback: { set: { enabled: false } } } } as unknown as CommandContext)
    await voiceCmd.run({ options: { fallback: { reset: {} } } } as unknown as CommandContext)
    await logCmd.run({ options: { set: { language: 'en_US' } } } as unknown as CommandContext)
    await logCmd.run({ options: { unset: {} } } as unknown as CommandContext)
    await logCmd.run({ options: { language: { language: 'zh_TW' } } } as unknown as CommandContext)
    await refreshCmd.run({ options: {} } as unknown as CommandContext)

    assert.deepEqual(dispatched, [
      { name: 'voice.join', options: undefined },
      { name: 'voice.leave', options: undefined },
      { name: 'voice.tts', options: { enabled: true, provider: 'xai' } },
      { name: 'voice.fallback.set', options: { enabled: false } },
      { name: 'voice.fallback.reset', options: undefined },
      { name: 'log.set', options: { language: 'en_US' } },
      { name: 'log.unset', options: undefined },
      { name: 'log.language', options: { language: 'zh_TW' } },
      { name: 'refresh_cache', options: undefined }
    ])
  })
})

describe('Discord runtime & assertDiscordToken', () => {
  it('assertDiscordToken validates token presence', () => {
    assert.throws(() => assertDiscordToken(makeDiscordConfig({ botToken: '' })), /Discord token missing/)
    assert.doesNotThrow(() => assertDiscordToken(makeDiscordConfig({ botToken: 'valid-token' })))
  })

  it('normalizes messages, voice presence, stream changes (suppressing switch-induced stream end), start() and stop()', async () => {
    const lang = new Lang(silentLogger())
    const discord = new Discord(makeDiscordConfig(), silentLogger(), lang, ['google-translate'])
    const client = discord.client

    // Attach fake bot user & stub connect/disconnect so no network occurs
    ;(client as unknown as { user: { id: string; username: string } }).user = { id: 'bot-1', username: 'VoiceLog' }
    let connected = false
    let disconnectedOpts: unknown
    client.connect = async () => {
      connected = true
    }
    client.disconnect = (opts: unknown) => {
      disconnectedOpts = opts
      client.emit('disconnect')
    }

    const messages: MessageView[] = []
    const presences: VoicePresenceChange[] = []
    const streams: VoiceStreamChange[] = []
    let readyCount = 0

    discord.onReady(() => {
      readyCount++
    })
    discord.onMessage((m) => messages.push(m))
    discord.onVoicePresence((c) => presences.push(c))
    discord.onVoiceStream((c) => streams.push(c))
    discord.onCommand(async () => undefined)

    assert.equal(discord.selfUserId(), 'bot-1')

    // MessageCreate ignores DM (guildID === undefined) and emits guild messages
    client.emit('messageCreate', { guildID: undefined } as never)
    client.emit('messageCreate', {
      guildID: 'g1',
      channel: { id: 'c1' },
      author: { id: 'u1', username: 'alice', globalName: 'Alice' },
      member: { id: 'u1', nick: null },
      timestamp: 100,
      content: 'hello',
      attachments: new Map(),
      channelMentions: [],
      roleMentions: [],
      mentions: []
    } as never)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].content, 'hello')

    // Build Member & VoiceChannel prototype objects matching instanceof checks
    const vc1 = Object.assign(Object.create(VoiceChannel.prototype), { id: 'vc-1', name: 'Room 1', guild: { id: 'g1' } })
    const vc2 = Object.assign(Object.create(VoiceChannel.prototype), { id: 'vc-2', name: 'Room 2', guild: { id: 'g1' } })
    const guildChannels = new Map([
      ['vc-1', vc1],
      ['vc-2', vc2]
    ])
    const member = Object.assign(Object.create(Member.prototype), {
      id: 'u1',
      user: { id: 'u1', username: 'alice', avatar: null, discriminator: '0', avatarURL: undefined },
      nick: 'Ali',
      guild: { id: 'g1', name: 'Guild 1', channels: guildChannels }
    })
    Object.defineProperty(member, 'voiceState', {
      value: { channelID: 'vc-1', selfStream: true },
      writable: true,
      configurable: true
    })

    // Join, leave, switch presence events
    client.emit('voiceChannelJoin', member, vc1)
    client.emit('voiceChannelLeave', member, vc1)
    client.emit('voiceChannelSwitch', member, vc2, vc1)
    assert.equal(presences.length, 3)
    assert.equal(presences[0].entered?.channelId, 'vc-1')
    assert.equal(presences[1].left?.channelId, 'vc-1')
    assert.equal(presences[2].left?.channelId, 'vc-1')
    assert.equal(presences[2].entered?.channelId, 'vc-2')

    // Stream-end right after voiceChannelSwitch in the same tick is suppressed!
    member.voiceState = { channelID: 'vc-2', selfStream: false }
    client.emit('voiceStateUpdate', member, { selfStream: true } as never)
    assert.equal(streams.length, 0)

    // After microtask clears switchedInTick, stream start and stop emit normally
    await new Promise((resolve) => setImmediate(resolve))
    member.voiceState = { channelID: 'vc-2', selfStream: true }
    client.emit('voiceStateUpdate', member, { selfStream: false } as never)
    member.voiceState = { channelID: 'vc-2', selfStream: false }
    client.emit('voiceStateUpdate', member, { selfStream: true } as never)
    // Unchanged selfStream or null channelID are ignored
    client.emit('voiceStateUpdate', member, { selfStream: false } as never)
    member.voiceState = { channelID: null, selfStream: false }
    client.emit('voiceStateUpdate', member, { selfStream: true } as never)
    assert.equal(streams.length, 2)
    assert.equal(streams[0].streaming, true)
    assert.equal(streams[1].streaming, false)

    // Warn/error/ready + start()/stop()
    ;(discord as unknown as { _command: { refreshCommands: () => void } })._command.refreshCommands = () => undefined
    client.emit('warn', 'w')
    client.emit('error', new Error('e'))
    client.emit('ready')
    assert.equal(readyCount, 1)

    await discord.start()
    assert.equal(connected, true)
    await discord.stop()
    assert.deepEqual(disconnectedOpts, { reconnect: false })
  })
})

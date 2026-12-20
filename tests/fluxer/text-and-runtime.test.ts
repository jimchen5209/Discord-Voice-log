import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { afterEach, describe, it } from 'node:test'
import { type Client, Events, GuildChannel, PermissionFlags } from '@fluxerjs/core'
import { InstanceConfigError } from '../../src/Fluxer/Discovery'
import { Fluxer } from '../../src/Fluxer/Fluxer'
import { FluxerTextOutput, failureReason } from '../../src/Fluxer/TextOutput'
import type { CommandRequest } from '../../src/Platform/Command'
import type { MessageView, VoiceStreamChange } from '../../src/Platform/Views'
import { Lang } from '../../src/Shared/Lang'
import { silentLogger, stubFetch } from '../helpers'

const CHANNEL_REF = { scope: { platform: 'fluxer' as const, instanceId: 'main', guildId: 'g1' }, channelId: 'ch-1' }

describe('FluxerTextOutput', () => {
  it('classifies HTTP failure reasons accurately', () => {
    assert.equal(failureReason({ statusCode: 403 }), 'forbidden')
    assert.equal(failureReason({ statusCode: 404 }), 'not_found')
    assert.equal(failureReason({ statusCode: 500 }), 'error')
    assert.equal(failureReason(new Error('network')), 'error')
  })

  it('send() handles disconnected client, success payload, and typed REST failures', async () => {
    let client: Client | undefined
    const output = new FluxerTextOutput(() => client, silentLogger())

    // Disconnected client
    assert.deepEqual(await output.send(CHANNEL_REF, [{ title: 'hi' }]), { ok: false, reason: 'error' })

    const posted: { path: string; body: unknown }[] = []
    let failWith: unknown
    client = {
      rest: {
        async post(path: string, opts: { body: unknown }) {
          if (failWith) throw failWith
          posted.push({ path, body: opts.body })
        }
      }
    } as unknown as Client

    assert.deepEqual(await output.send(CHANNEL_REF, [{ title: 'Hello' }]), { ok: true })
    assert.equal(posted[0].path, '/channels/ch-1/messages')

    failWith = { statusCode: 403 }
    assert.deepEqual(await output.send(CHANNEL_REF, [{ title: 'Denied' }]), { ok: false, reason: 'forbidden' })

    failWith = { statusCode: 404 }
    assert.deepEqual(await output.send(CHANNEL_REF, [{ title: 'Gone' }]), { ok: false, reason: 'not_found' })

    failWith = new Error('boom')
    assert.deepEqual(await output.send(CHANNEL_REF, [{ title: 'Err' }]), { ok: false, reason: 'error' })
  })

  it('canSendEmbeds checks cached guild/channel and ViewChannel + SendMessages + EmbedLinks bits', () => {
    const ch = Object.assign(Object.create(GuildChannel.prototype), { id: 'ch-1', guildId: 'g1', name: 'general' })
    const wrongGuildCh = Object.assign(Object.create(GuildChannel.prototype), { id: 'ch-2', guildId: 'g2', name: 'other' })
    let granted = new Set<bigint>([PermissionFlags.ViewChannel, PermissionFlags.SendMessages, PermissionFlags.EmbedLinks])

    const client = {
      channels: new Map([
        ['ch-1', ch],
        ['ch-2', wrongGuildCh]
      ]),
      guilds: new Map([
        [
          'g1',
          {
            members: {
              me: {
                permissionsIn: () => ({ has: (flag: bigint) => granted.has(flag) })
              }
            }
          }
        ]
      ])
    } as unknown as Client

    const output = new FluxerTextOutput(() => client, silentLogger())
    assert.equal(output.canSendEmbeds(CHANNEL_REF), true)
    assert.equal(output.canSendEmbeds({ ...CHANNEL_REF, channelId: 'ch-2' }), false)
    assert.equal(output.canSendEmbeds({ ...CHANNEL_REF, channelId: 'missing' }), false)

    granted = new Set<bigint>([PermissionFlags.ViewChannel, PermissionFlags.SendMessages])
    assert.equal(output.canSendEmbeds(CHANNEL_REF), false)
  })
})

describe('Fluxer runtime commands, messages, streams, start failure & stop', () => {
  let restoreFetch: (() => void) | undefined

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  it('routes Ready, MessageCreate (regular + command + help), VoiceStateUpdate stream, and stop() cleanly', async () => {
    const lang = new Lang(silentLogger())
    const fluxer = new Fluxer({ id: 'main', enabled: true, origin: 'https://fluxer.example', botToken: 'tok', admins: ['admin-1'], voice: false }, silentLogger(), lang, ['xai'])

    let readyCalls = 0
    const messages: MessageView[] = []
    const streams: VoiceStreamChange[] = []
    const commands: CommandRequest[] = []
    fluxer.onReady(() => {
      readyCalls++
    })
    fluxer.onMessage((m) => messages.push(m))
    fluxer.onVoiceStream((s) => streams.push(s))
    fluxer.onCommand(async (req) => {
      commands.push(req)
    })

    const ch = Object.assign(Object.create(GuildChannel.prototype), { id: 'vc-1', guildId: 'g1', name: 'Lounge' })
    const fetchedMember = {
      id: 'admin-1',
      guild: { id: 'g1' },
      displayName: 'Admin',
      user: { id: 'admin-1', username: 'admin', bot: false },
      displayAvatarURL: () => undefined,
      permissions: { has: (flag: bigint) => flag === PermissionFlags.ManageMessages }
    }
    let destroyed = false
    const fakeClient = Object.assign(new EventEmitter(), {
      user: { id: 'bot-1', username: 'VoiceLog' },
      channels: new Map([['vc-1', ch]]),
      guilds: new Map([
        [
          'g1',
          {
            id: 'g1',
            name: 'Guild 1',
            roles: new Map(),
            members: Object.assign(new Map([['admin-1', fetchedMember]]), {
              fetch: async (id: string) => {
                if (id === 'missing') throw new Error('404')
                return fetchedMember
              }
            })
          }
        ]
      ]),
      destroy: async () => {
        destroyed = true
      }
    })

    const internal = fluxer as unknown as { client: unknown; listen(c: unknown): void; presenceQueue: Promise<void> }
    internal.client = fakeClient
    internal.listen(fakeClient)

    // Ready fires once even if emitted twice
    fakeClient.emit(Events.Ready)
    fakeClient.emit(Events.Ready)
    assert.equal(readyCalls, 1)
    assert.equal(fluxer.selfUserId(), 'bot-1')

    // Stream start via VoiceStateUpdate
    fakeClient.emit(Events.VoiceStatesSync, {
      guildId: 'g1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire fields
      voiceStates: [{ guild_id: 'g1', user_id: 'admin-1', connection_id: 'c1', channel_id: 'vc-1', self_stream: false, version: 1 }]
    })
    fakeClient.emit(Events.VoiceStateUpdate, {
      // biome-ignore lint/style/useNamingConvention: Fluxer wire fields
      guild_id: 'g1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire fields
      user_id: 'admin-1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire fields
      connection_id: 'c1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire fields
      channel_id: 'vc-1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire fields
      self_stream: true,
      version: 2
    })
    await internal.presenceQueue
    assert.equal(streams.length, 1)
    assert.equal(streams[0].streaming, true)

    // Regular message goes to onMessage; mention command goes to onCommand; invalid command replies with help
    const replies: unknown[] = []
    const makeMsg = (content: string, authorId = 'admin-1', bot = false) => ({
      guildId: 'g1',
      channelId: 'vc-1',
      author: { id: authorId, username: 'admin', globalName: 'Admin', bot },
      member: { nick: null },
      createdAt: new Date(1000),
      content,
      attachments: new Map(),
      stickers: [],
      messageSnapshots: [],
      mentionRoles: [],
      mentions: [],
      reply: async (payload: unknown) => {
        replies.push(payload)
        return { edit: async () => undefined }
      }
    })

    fakeClient.emit(Events.MessageCreate, makeMsg('plain chat'))
    assert.equal(messages.length, 1)

    fakeClient.emit(Events.MessageCreate, makeMsg('<@bot-1> voice join'))
    fakeClient.emit(Events.MessageCreate, makeMsg('<@bot-1> invalid_cmd'))
    fakeClient.emit(Events.MessageCreate, makeMsg('<@bot-1> voice join', 'bot-other', true))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(commands.length, 1)
    assert.equal(commands[0].name, 'voice.join')
    assert.equal(commands[0].access.botAdmin, true)
    assert.equal(commands[0].access.manageMessages, true)
    assert.deepEqual(commands[0].operatorVoiceChannels(), ['vc-1'])
    assert.equal(replies.length, 1)

    // stop() destroys client and is idempotent
    await fluxer.stop()
    assert.equal(destroyed, true)
    assert.equal(fluxer.selfUserId(), '')
    await fluxer.stop()
  })

  it('start() rejects with InstanceConfigError on permanent discovery failure without leaking client', async () => {
    restoreFetch = stubFetch(async () => new Response('not found', { status: 404 }))
    const lang = new Lang(silentLogger())
    const fluxer = new Fluxer({ id: 'bad', enabled: true, origin: 'https://bad.fluxer.example', botToken: 'tok', admins: [], voice: true }, silentLogger(), lang, [])
    await assert.rejects(() => fluxer.start(), InstanceConfigError)
    assert.equal(fluxer.voice, undefined)
  })
})

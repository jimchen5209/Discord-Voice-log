import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { type Client, Events, GatewayOpcodes } from '@fluxerjs/core'
import type { RtpPacket } from 'werift'
import { VoicePresenceTracker } from '../../src/Fluxer/Presence'
import { FluxerVoiceManager } from '../../src/Fluxer/Voice/Connection'
import type { LiveKitSession } from '../../src/Fluxer/Voice/LiveKitSession'
import { FluxerVoicePlayback } from '../../src/Fluxer/Voice/Playback'
import type { GuildKey } from '../../src/Platform/Scope'
import { makeOggPage, mockSleep, silentLogger, withTempDir } from '../helpers'

const GUILD: GuildKey = { platform: 'fluxer', instanceId: 'main', guildId: '100000000000000001' }

class FakeLiveKitSession extends EventEmitter {
  public lost = false
  public heard = true
  public endpoint: string
  public token: string
  public closedWith: boolean[] = []
  public written: RtpPacket[] = []
  public openError: Error | undefined

  constructor(endpoint: string, token: string) {
    super()
    this.endpoint = endpoint
    this.token = token
  }

  public async open() {
    if (this.openError) throw this.openError
  }

  public write(packet: RtpPacket) {
    this.written.push(packet)
  }

  public close(sendLeave: boolean) {
    this.lost = true
    this.closedWith.push(sendLeave)
  }
}

function makeFakeClient() {
  const gatewayPayloads: { shardId: number; payload: { op: number; d: Record<string, unknown> } }[] = []
  const client = Object.assign(new EventEmitter(), {
    user: { id: 'bot-1' },
    ws: { getShardCount: () => 2 },
    guilds: new Map(),
    sendToGateway(shardId: number, payload: { op: number; d: Record<string, unknown> }) {
      gatewayPayloads.push({ shardId, payload })
    }
  })
  return { client: client as unknown as Client & EventEmitter, gatewayPayloads }
}

describe('FluxerVoiceManager & FluxerVoice', () => {
  it('connects via VoiceStateAck + VoiceServerUpdate, cleans stale connections, switches channels, and plays OGG audio', async () => {
    const { client, gatewayPayloads } = makeFakeClient()
    const created: FakeLiveKitSession[] = []

    const manager = new FluxerVoiceManager(client, {
      logger: silentLogger(),
      ownConnections: () => [{ connectionId: 'stale-conn', channelId: 'vc-old' }],
      createSession: (endpoint, token) => {
        const s = new FakeLiveKitSession(endpoint, token)
        created.push(s)
        return s as unknown as LiveKitSession
      }
    })

    try {
      const voice = manager.createSession(GUILD, 'vc-1')
      // Stale connection in vc-old gets a leave; join sent with mutation_id
      assert.equal(gatewayPayloads.length, 2)
      assert.equal(gatewayPayloads[0].payload.op, GatewayOpcodes.VoiceStateUpdate)
      assert.equal(gatewayPayloads[0].payload.d.connection_id, 'stale-conn')
      assert.equal(gatewayPayloads[0].payload.d.channel_id, null)
      assert.equal(gatewayPayloads[1].payload.d.channel_id, 'vc-1')
      const mutationId = String(gatewayPayloads[1].payload.d.mutation_id)

      // Deliver ack + server grant
      // biome-ignore lint/style/useNamingConvention: Fluxer event fields
      client.emit(Events.VoiceStateAck, { mutation_id: mutationId, connection_id: 'conn-1', status: 'ok' })
      client.emit(Events.VoiceServerUpdate, {
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        guild_id: GUILD.guildId,
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        connection_id: 'conn-1',
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        channel_id: 'vc-1',
        endpoint: 'wss://voice.fluxer.com',
        token: 'tok-1'
      })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(voice.isReady(), true)
      assert.equal(voice.init, false)
      assert.equal(created.length, 1)

      // Play a real Ogg Opus file through PlaybackQueue -> writes Opus + 5 trailing silence frames
      await withTempDir(async (tempDir) => {
        const oggPath = join(tempDir, 'clip.ogg')
        const ogg = Buffer.concat([makeOggPage([Buffer.from('OpusHead')]), makeOggPage([Buffer.from('OpusTags')]), makeOggPage([Buffer.from([0xf8, 0x01, 0x02])])])
        writeFileSync(oggPath, ogg)
        const result = await voice.playback.enqueue({ path: oggPath, format: 'ogg' })
        assert.equal(result, 'played')
        assert.equal(created[0].written.length, 6) // 1 audio packet + 5 silence frames
      })

      // switchChannel leaves conn-1, closes first LiveKitSession, and sends join for vc-2
      voice.switchChannel('vc-2')
      assert.equal(voice.channelId, 'vc-2')
      assert.deepEqual(created[0].closedWith, [true])
      assert.equal(
        gatewayPayloads.some((p) => p.payload.d.connection_id === 'conn-1' && p.payload.d.channel_id === null),
        true
      )
      assert.equal(gatewayPayloads.at(-1)?.payload.d.channel_id, 'vc-2')

      // Abandon before ack -> when late ack arrives with connection_id, manager sends leave
      const abandonedMutation = String(gatewayPayloads.at(-1)?.payload.d.mutation_id)
      voice.destroy()
      // biome-ignore lint/style/useNamingConvention: Fluxer event fields
      client.emit(Events.VoiceStateAck, { mutation_id: abandonedMutation, connection_id: 'late-conn', status: 'ok' })
      assert.equal(
        gatewayPayloads.some((p) => p.payload.d.connection_id === 'late-conn' && p.payload.d.channel_id === null),
        true
      )
    } finally {
      manager.dispose()
      // Dispose is idempotent
      manager.dispose()
    }
  })

  it('rejects insecure/private endpoints, handles rejected ack, reconnects on non-fatal loss, and stops on fatal loss or removal', async (t) => {
    mockSleep(t)
    const { client, gatewayPayloads } = makeFakeClient()
    let nextOpenError: Error | undefined
    const sessions: FakeLiveKitSession[] = []

    const manager = new FluxerVoiceManager(client, {
      logger: silentLogger(),
      ownConnections: () => [],
      createSession: (endpoint, token) => {
        const s = new FakeLiveKitSession(endpoint, token)
        s.openError = nextOpenError
        nextOpenError = undefined
        sessions.push(s)
        return s as unknown as LiveKitSession
      }
    })

    try {
      // Rejected ack closes session
      const rejected = manager.createSession(GUILD, 'vc-rej')
      // biome-ignore lint/style/useNamingConvention: Fluxer event fields
      client.emit(Events.VoiceStateAck, { mutation_id: rejected.mutationId, status: 'rejected', error_code: 'NO_PERM' })
      assert.equal(rejected.isReady(), false)
      assert.equal(rejected.init, false)

      // Private / non-TLS endpoints rejected
      for (const badEndpoint of ['ws://voice.fluxer.com', 'wss://127.0.0.1:7880']) {
        const bad = manager.createSession(GUILD, 'vc-bad')
        client.emit(Events.VoiceServerUpdate, {
          // biome-ignore lint/style/useNamingConvention: Fluxer event fields
          guild_id: GUILD.guildId,
          // biome-ignore lint/style/useNamingConvention: Fluxer event fields
          channel_id: 'vc-bad',
          endpoint: badEndpoint,
          token: 'tok'
        })
        assert.equal(bad.isReady(), false)
        assert.equal(bad.init, false)
      }

      // Unowned grant sends leave when no session is waiting
      client.emit(Events.VoiceServerUpdate, {
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        guild_id: GUILD.guildId,
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        connection_id: 'orphan-conn',
        endpoint: 'wss://voice.fluxer.com',
        token: 'tok'
      })
      assert.equal(
        gatewayPayloads.some((p) => p.payload.d.connection_id === 'orphan-conn' && p.payload.d.channel_id === null),
        true
      )

      // Connect, refresh token, recover via non-fatal reconnect (after 1 failed attempt), then close on fatal loss
      const voice = manager.createSession(GUILD, 'vc-ok')
      client.emit(Events.VoiceServerUpdate, {
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        guild_id: GUILD.guildId,
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        connection_id: 'conn-ok',
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        channel_id: 'vc-ok',
        endpoint: 'wss://voice.fluxer.com',
        token: 'tok-initial'
      })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(voice.isReady(), true)

      // Refresh token + non-fatal loss triggers reconnect using refreshed token
      sessions[0].emit('token', 'tok-refreshed')
      nextOpenError = new Error('transient open error')
      sessions[0].emit('lost', false, 'dropped')
      for (let i = 0; i < 10 && sessions.length < 3; i++) {
        await new Promise((resolve) => setImmediate(resolve))
      }
      assert.equal(sessions.length, 3)
      assert.equal(sessions[2].token, 'tok-refreshed')
      assert.equal(voice.isReady(), true)

      // Fatal loss closes immediately without reconnecting or sending gateway leave
      const leavesBeforeFatal = gatewayPayloads.filter((p) => p.payload.d.connection_id === 'conn-ok' && p.payload.d.channel_id === null).length
      sessions[2].emit('lost', true, 'PARTICIPANT_REMOVED')
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(voice.isReady(), false)
      assert.equal(sessions.length, 3)
      assert.equal(gatewayPayloads.filter((p) => p.payload.d.connection_id === 'conn-ok' && p.payload.d.channel_id === null).length, leavesBeforeFatal)

      // Removed by moderator via VoiceStateUpdate (channel_id: null) closes without sending leave
      const modVoice = manager.createSession(GUILD, 'vc-mod')
      client.emit(Events.VoiceServerUpdate, {
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        guild_id: GUILD.guildId,
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        connection_id: 'conn-mod',
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        channel_id: 'vc-mod',
        endpoint: 'wss://voice.fluxer.com',
        token: 'tok-mod'
      })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(modVoice.isReady(), true)
      const leavesBefore = gatewayPayloads.filter((p) => p.payload.d.connection_id === 'conn-mod' && p.payload.d.channel_id === null).length
      client.emit(Events.VoiceStateUpdate, {
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        guild_id: GUILD.guildId,
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        user_id: 'bot-1',
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        connection_id: 'conn-mod',
        // biome-ignore lint/style/useNamingConvention: Fluxer event fields
        channel_id: null
      })
      assert.equal(modVoice.isReady(), false)
      const leavesAfter = gatewayPayloads.filter((p) => p.payload.d.connection_id === 'conn-mod' && p.payload.d.channel_id === null).length
      assert.equal(leavesAfter, leavesBefore)
    } finally {
      manager.dispose()
    }
  })
})

describe('FluxerVoicePlayback', () => {
  it('computes humanCount excluding bots/self, returns undefined for unknown guild, and connects/disposes cleanly', () => {
    const { client, gatewayPayloads } = makeFakeClient()
    const tracker = new VoicePresenceTracker()
    const playback = new FluxerVoicePlayback(client, tracker, silentLogger())

    assert.equal(playback.adoptExisting(GUILD), undefined)
    assert.equal(playback.humanCount({ scope: GUILD, channelId: 'vc-1' }), undefined)

    // Populate guild members & voice states (human u1, cached bot b1, self bot-1, uncached human u2)
    ;(client.guilds as unknown as Map<string, unknown>).set(GUILD.guildId, {
      members: new Map([
        ['u1', { user: { bot: false } }],
        ['b1', { user: { bot: true } }],
        ['bot-1', { user: { bot: true } }]
      ])
    })
    tracker.rebaseline(GUILD.guildId, [
      { guildId: GUILD.guildId, userId: 'u1', connectionId: 'c1', channelId: 'vc-1' },
      { guildId: GUILD.guildId, userId: 'b1', connectionId: 'c2', channelId: 'vc-1' },
      { guildId: GUILD.guildId, userId: 'bot-1', connectionId: 'c3', channelId: 'vc-1' },
      { guildId: GUILD.guildId, userId: 'u2', connectionId: 'c4', channelId: 'vc-1' }
    ])
    assert.equal(playback.humanCount({ scope: GUILD, channelId: 'vc-1' }), 2)

    const session = playback.connect(GUILD, 'vc-1')
    try {
      assert.equal(session.channelId, 'vc-1')
      assert.equal(
        gatewayPayloads.some((p) => p.payload.d.channel_id === 'vc-1'),
        true
      )
    } finally {
      playback.dispose()
    }
    assert.equal(session.isReady(), false)
  })
})

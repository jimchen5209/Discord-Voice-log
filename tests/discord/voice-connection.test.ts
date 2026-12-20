import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import type { Client, VoiceConnection } from '@projectdysnomia/dysnomia'
import type { Discord } from '../../src/Discord/Discord'
import { DISCORD_SCOPE } from '../../src/Discord/Mapping'
import { DiscordVoice, DiscordVoicePlayback } from '../../src/Discord/VoiceConnection'
import type { GuildKey } from '../../src/Platform/Scope'
import { silentLogger } from '../helpers'

const GUILD: GuildKey = { ...DISCORD_SCOPE, guildId: 'g-1' }

class FakeVoiceConnection extends EventEmitter {
  public ready = true
  public channelID: string
  public played: { path: string; options: unknown }[] = []
  public stoppedCount = 0
  public throwOnPlay: Error | undefined

  constructor(channelID: string, ready = true) {
    super()
    this.channelID = channelID
    this.ready = ready
  }

  public play(path: string, options: unknown) {
    if (this.throwOnPlay) {
      const err = this.throwOnPlay
      this.throwOnPlay = undefined
      throw err
    }
    this.played.push({ path, options })
  }

  public stopPlaying() {
    this.stoppedCount++
  }
}

function makeFakeDiscord() {
  const voiceConnections = new Map<string, FakeVoiceConnection>()
  const channels = new Map<string, { voiceMembers?: Map<string, { bot: boolean }> }>()
  const leftChannels: string[] = []
  const closedGuilds: string[] = []
  let joinImpl: (channelId: string) => Promise<FakeVoiceConnection> = async (channelId) => new FakeVoiceConnection(channelId)

  const client = {
    voiceConnections,
    getChannel: (id: string) => channels.get(id),
    joinVoiceChannel: (channelId: string) => joinImpl(channelId),
    leaveVoiceChannel: (channelId: string) => {
      leftChannels.push(channelId)
    },
    closeVoiceConnection: (guildId: string) => {
      closedGuilds.push(guildId)
    }
  } as unknown as Client

  const discord = { client, logger: silentLogger() } as unknown as Discord
  return {
    discord,
    voiceConnections,
    channels,
    leftChannels,
    closedGuilds,
    setJoinImpl(fn: (channelId: string) => Promise<FakeVoiceConnection>) {
      joinImpl = fn
    }
  }
}

describe('DiscordVoicePlayback', () => {
  it('connects, adopts existing ready voice connections, and counts non-bot humans', async () => {
    const f = makeFakeDiscord()
    const playback = new DiscordVoicePlayback(f.discord)

    // Uncached channel -> 0 humans
    assert.equal(playback.humanCount({ scope: GUILD, channelId: 'missing' }), 0)

    f.channels.set('vc-1', {
      voiceMembers: new Map([
        ['u1', { bot: false }],
        ['b1', { bot: true }],
        ['u2', { bot: false }]
      ])
    })
    assert.equal(playback.humanCount({ scope: GUILD, channelId: 'vc-1' }), 2)

    // adoptExisting returns undefined when none or not ready
    assert.equal(playback.adoptExisting(GUILD), undefined)
    f.voiceConnections.set(GUILD.guildId, new FakeVoiceConnection('vc-1', false))
    assert.equal(playback.adoptExisting(GUILD), undefined)

    // Ready connection is adopted immediately without joining
    const existing = new FakeVoiceConnection('vc-1', true)
    f.voiceConnections.set(GUILD.guildId, existing)
    const adopted = playback.adoptExisting(GUILD)
    assert.ok(adopted)
    assert.equal(adopted.channelId, 'vc-1')
    assert.equal(adopted.isReady(), true)
    assert.equal(adopted.init, false)
    adopted.destroy()

    // connect() creates a new session
    const connected = playback.connect(GUILD, 'vc-2')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(connected.channelId, 'vc-2')
    assert.equal(connected.isReady(), true)
    connected.destroy()
  })
})

describe('DiscordVoice lifecycle, dropLate, playback & reconnect', () => {
  it('handles join failure, switchChannel, and dropLate closing orphan connections without affecting newer owners', async () => {
    const f = makeFakeDiscord()
    const owners = new Map<string, DiscordVoice>()

    // 1. joinVoiceChannel rejects -> session stays not ready, init becomes false
    f.setJoinImpl(async () => {
      throw new Error('voice region down')
    })
    const failed = new DiscordVoice(f.discord, GUILD.guildId, 'vc-fail', owners)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(failed.isReady(), false)
    assert.equal(failed.init, false)
    failed.destroy()

    // 2. Late join resolving after destroy() while still guild owner triggers closeVoiceConnection
    let resolveLate!: (conn: FakeVoiceConnection) => void
    f.setJoinImpl(
      () =>
        new Promise<FakeVoiceConnection>((resolve) => {
          resolveLate = resolve
        })
    )
    const abandoned = new DiscordVoice(f.discord, GUILD.guildId, 'vc-1', owners)
    abandoned.destroy()
    // switchChannel after destroy is a no-op
    abandoned.switchChannel('vc-ignored')
    resolveLate(new FakeVoiceConnection('vc-1'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(f.closedGuilds, [GUILD.guildId])
    assert.equal(owners.has(GUILD.guildId), false)

    // 3. Late join resolving after a newer owner took over does NOT close the newer owner's connection
    let resolveOlder!: (conn: FakeVoiceConnection) => void
    f.setJoinImpl(
      () =>
        new Promise<FakeVoiceConnection>((resolve) => {
          resolveOlder = resolve
        })
    )
    const older = new DiscordVoice(f.discord, GUILD.guildId, 'vc-old', owners)
    older.destroy()
    f.setJoinImpl(async (ch) => new FakeVoiceConnection(ch))
    const newer = new DiscordVoice(f.discord, GUILD.guildId, 'vc-new', owners)
    resolveOlder(new FakeVoiceConnection('vc-old'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(f.closedGuilds, [GUILD.guildId]) // unchanged
    assert.equal(newer.isReady(), true)

    // 4. switchChannel leaves old channel and joins new channel
    newer.switchChannel('vc-switched')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(newer.channelId, 'vc-switched')
    assert.equal(f.leftChannels.includes('vc-new'), true)
    assert.equal(newer.isReady(), true)
    newer.destroy()
    // destroy() is idempotent
    newer.destroy()
  })

  it('plays assets in FIFO order, handles abort, play() throw, and PlaybackQueue timeout without wedging', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const f = makeFakeDiscord()
    const conn = new FakeVoiceConnection('vc-1', true)
    const owners = new Map<string, DiscordVoice>()
    const voice = new DiscordVoice(f.discord, GUILD.guildId, 'vc-1', owners, conn as unknown as VoiceConnection, 50)

    // Normal play resolves on 'end'
    const p1 = voice.playback.enqueue({ path: 'clip-1.pcm', format: 'pcm' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(conn.played.length, 1)
    assert.equal(conn.played[0].path, 'clip-1.pcm')
    conn.emit('end')
    assert.equal(await p1, 'played')

    // Synchronous throw from voice.play() finishes cleanly and lets next item play
    conn.throwOnPlay = new Error('decoder error')
    const pThrow = voice.playback.enqueue({ path: 'bad.pcm', format: 'pcm' })
    const pNext = voice.playback.enqueue({ path: 'clip-2.ogg', format: 'ogg' })
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(conn.played.at(-1)?.path, 'clip-2.ogg')
    conn.emit('end')
    assert.deepEqual(await Promise.all([pThrow, pNext]), ['played', 'played'])

    // Timeout aborts playback (calls stopPlaying) and allows subsequent playback
    const pHang = voice.playback.enqueue({ path: 'hang.pcm', format: 'pcm' })
    const pAfter = voice.playback.enqueue({ path: 'after.pcm', format: 'pcm' })
    await new Promise((resolve) => setImmediate(resolve))
    const stopsBefore = conn.stoppedCount
    t.mock.timers.tick(50)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(conn.stoppedCount > stopsBefore, true)
    conn.emit('end')
    assert.deepEqual(await Promise.all([pHang, pAfter]), ['timeout', 'played'])

    voice.destroy()
  })

  it('handles warn/error/debug, reconnects 5s after disconnect, and updates channel on ready', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const f = makeFakeDiscord()
    const conns: FakeVoiceConnection[] = []
    f.setJoinImpl(async (ch) => {
      const c = new FakeVoiceConnection(ch)
      conns.push(c)
      return c
    })

    const owners = new Map<string, DiscordVoice>()
    const voice = new DiscordVoice(f.discord, GUILD.guildId, 'vc-1', owners)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(conns.length, 1)

    conns[0].emit('warn', 'minor jitter')
    conns[0].emit('error', new Error('udp hiccup'))
    conns[0].emit('debug', 'heartbeat')

    // Disconnect tears down voice, marks init=true, and schedules 5s reconnect
    conns[0].emit('disconnect', new Error('dropped'))
    assert.equal(voice.init, true)
    assert.equal(voice.isReady(), false)
    assert.equal(f.leftChannels.includes('vc-1'), true)

    t.mock.timers.tick(5000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(conns.length, 2)
    assert.equal(voice.isReady(), true)

    // Server-side move followed by 'ready' updates channelId and switches
    conns[1].channelID = 'vc-moved'
    conns[1].emit('ready')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(voice.channelId, 'vc-moved')
    assert.equal(conns.length, 3)

    voice.destroy()
  })
})

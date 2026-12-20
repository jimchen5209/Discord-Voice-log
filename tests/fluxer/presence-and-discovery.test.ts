import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { afterEach, describe, it } from 'node:test'
import { Events, GuildChannel } from '@fluxerjs/core'
import { isConfigError } from '../../src/App/Bot'
import { discoverInstance, InstanceConfigError, isTrustedEndpoint } from '../../src/Fluxer/Discovery'
import { Fluxer } from '../../src/Fluxer/Fluxer'
import { commandText, genHelpEmbed, isCommand, parseCommand } from '../../src/Fluxer/MentionCommand'
import { VoicePresenceTracker } from '../../src/Fluxer/Presence'
import { isPrivateEndpoint } from '../../src/Fluxer/Voice/LiveKitSession'
import type { VoicePresenceChange } from '../../src/Platform/Views'
import { Lang } from '../../src/Shared/Lang'
import { silentLogger, stubFetch } from '../helpers'

describe('Fluxer VoicePresenceTracker (#548 & #549)', () => {
  it('B1: returns undefined when guild has no snapshot instead of fabricating state', () => {
    const tracker = new VoicePresenceTracker()
    assert.equal(tracker.usersIn('g1', 'c1'), undefined)
    assert.equal(tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', version: 1 }), undefined)

    tracker.rebaseline('g1', [{ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', version: 1 }])
    assert.deepEqual(tracker.usersIn('g1', 'c1'), ['u1'])

    tracker.forget('g1')
    assert.equal(tracker.usersIn('g1', 'c1'), undefined)
    assert.equal(tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c2', version: 2 }), undefined)
  })

  it('C4: ended connection ignores stale versioned and versionless updates until ENDED_TTL_MS', () => {
    const tracker = new VoicePresenceTracker()
    const t0 = 1_000_000
    tracker.rebaseline('g1', [{ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', version: 5 }])

    // Older version is ignored
    assert.equal(tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c2', version: 4 }, t0), undefined)

    // Leave at version 5 ends the connection
    const leave = tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: null, version: 5 }, t0)
    assert.deepEqual(leave, { kind: 'presence', delta: { guildId: 'g1', userId: 'u1', connectionId: 'conn-1', left: 'c1', entered: undefined } })

    // Same version cannot revive it
    assert.equal(tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', version: 5 }, t0 + 1000), undefined)
    // Versionless late update cannot revive ended connection
    assert.equal(tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1' }, t0 + 2000), undefined)

    // After ENDED_TTL_MS (10 min), versionless join is accepted again
    const revived = tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c2' }, t0 + 10 * 60 * 1000 + 1)
    assert.deepEqual(revived, { kind: 'presence', delta: { guildId: 'g1', userId: 'u1', connectionId: 'conn-1', left: undefined, entered: 'c2' } })
  })

  it('#549: omitted selfStream preserves previous boolean and emits accurate VoiceStateDelta on changes', () => {
    const tracker = new VoicePresenceTracker()
    tracker.rebaseline('g1', [{ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', selfStream: false, version: 1 }])

    // Start streaming
    const start = tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', selfStream: true, version: 2 })
    assert.deepEqual(start, { kind: 'stream', delta: { guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', streaming: true } })

    // Mute/deafen update omitting selfStream preserves true and emits nothing
    const omitted = tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', version: 3 })
    assert.equal(omitted, undefined)

    // Explicit false emits stream end
    const stop = tracker.apply({ guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', selfStream: false, version: 4 })
    assert.deepEqual(stop, { kind: 'stream', delta: { guildId: 'g1', userId: 'u1', connectionId: 'conn-1', channelId: 'c1', streaming: false } })
  })
})

describe('Fluxer pendingLeaves (#548 B2)', () => {
  it('clears pendingLeaves on subsequent join (emitting one move) and drops pendingLeaves on guild snapshot', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const lang = new Lang(silentLogger())
    const fluxer = new Fluxer({ id: 'test', enabled: true, origin: 'https://fluxer.example', botToken: 'tok', admins: [], voice: false }, silentLogger(), lang, [
      'google-translate'
    ])
    const events: VoicePresenceChange[] = []
    fluxer.onVoicePresence((change) => events.push(change))

    const makeChannel = (id: string, name: string) => Object.assign(Object.create(GuildChannel.prototype), { id, guildId: 'g1', name })
    const c1 = makeChannel('c1', 'Room 1')
    const c2 = makeChannel('c2', 'Room 2')
    const fakeGuild = {
      id: 'g1',
      name: 'Test Guild',
      members: new Map([['u1', { id: 'u1', guild: { id: 'g1' }, displayName: 'Alice', displayAvatarURL: () => undefined, user: { id: 'u1', username: 'alice', bot: false } }]]),
      channels: new Map([
        ['c1', c1],
        ['c2', c2]
      ])
    }
    const fakeClient = Object.assign(new EventEmitter(), {
      user: { id: 'bot-1', username: 'Bot' },
      guilds: new Map([['g1', fakeGuild]]),
      channels: new Map([
        ['c1', c1],
        ['c2', c2]
      ]),
      destroy: async () => undefined
    })

    const internal = fluxer as unknown as {
      listen(client: unknown): void
      presenceQueue: Promise<void>
      pendingLeaves: Map<string, unknown>
    }
    internal.listen(fakeClient)

    // Baseline user in c1
    fakeClient.emit(Events.VoiceStatesSync, {
      guildId: 'g1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      voiceStates: [{ guild_id: 'g1', user_id: 'u1', connection_id: 'conn-1', session_id: 'sess-1', channel_id: 'c1', version: 1 }]
    })

    // User leaves c1 -> held in pendingLeaves
    fakeClient.emit(Events.VoiceStateUpdate, {
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      guild_id: 'g1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      user_id: 'u1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      connection_id: 'conn-1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      session_id: 'sess-1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      channel_id: null,
      version: 1
    })
    assert.equal(internal.pendingLeaves.size, 1)
    assert.equal(events.length, 0)

    // Same session joins c2 within grace window -> pendingLeaves cleared, emitted as single move with previousId
    fakeClient.emit(Events.VoiceStateUpdate, {
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      guild_id: 'g1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      user_id: 'u1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      connection_id: 'conn-2',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      session_id: 'sess-1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      channel_id: 'c2',
      version: 2
    })
    await internal.presenceQueue
    assert.equal(internal.pendingLeaves.size, 0)
    assert.equal(events.length, 1)
    assert.equal(events[0].left?.channelId, 'c1')
    assert.equal(events[0].entered?.channelId, 'c2')
    assert.equal(events[0].connection?.previousId, 'conn-1')
    assert.equal(events[0].connection?.id, 'conn-2')

    // User leaves c2, then VoiceStatesSync arrives -> pending leave is dropped cleanly without firing after timer
    fakeClient.emit(Events.VoiceStateUpdate, {
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      guild_id: 'g1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      user_id: 'u1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      connection_id: 'conn-2',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      session_id: 'sess-1',
      // biome-ignore lint/style/useNamingConvention: Fluxer wire format
      channel_id: null,
      version: 2
    })
    assert.equal(internal.pendingLeaves.size, 1)
    fakeClient.emit(Events.VoiceStatesSync, { guildId: 'g1', voiceStates: [] })
    assert.equal(internal.pendingLeaves.size, 0)
    t.mock.timers.tick(5000)
    await internal.presenceQueue
    assert.equal(events.length, 1)
  })
})

describe('Fluxer Discovery, isPrivateEndpoint & isConfigError (#548 B4 & B5)', () => {
  let restoreFetch: (() => void) | undefined

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  it('B4: isPrivateEndpoint classifies loopback, private, link-local, IPv6 private ranges vs public hosts', () => {
    const privateEndpoints = [
      'wss://localhost/rtc',
      'wss://sub.localhost/rtc',
      'wss://localhost./rtc',
      'wss://127.0.0.1:7880',
      'wss://127.255.255.254',
      'wss://10.0.0.1',
      'wss://10.255.255.254',
      'wss://172.16.0.1',
      'wss://172.31.255.254',
      'wss://192.168.0.1',
      'wss://169.254.169.254',
      'wss://100.64.0.1',
      'wss://0.0.0.1',
      'wss://[::1]:7880',
      'wss://[::]:7880',
      'wss://[fc00::1]',
      'wss://[fd12:3456::1]',
      'wss://[fe80::1]'
    ]
    for (const ep of privateEndpoints) {
      assert.equal(isPrivateEndpoint(ep), true, `expected private: ${ep}`)
    }

    const publicEndpoints = [
      'wss://voice.fluxer.com',
      'wss://8.8.8.8',
      'wss://1.1.1.1',
      'wss://172.15.255.254',
      'wss://172.32.0.1',
      'wss://[2001:4860:4860::8888]',
      'not a url ://'
    ]
    for (const ep of publicEndpoints) {
      assert.equal(isPrivateEndpoint(ep), false, `expected public/non-private: ${ep}`)
    }
  })

  it('B5: isConfigError & discoverInstance classify permanent config errors vs transient errors', async () => {
    assert.equal(isConfigError(new InstanceConfigError('bad origin')), true)
    assert.equal(isConfigError({ statusCode: 401 }), true)
    assert.equal(isConfigError({ statusCode: 403 }), true)
    assert.equal(isConfigError({ code: 'INVALID_TOKEN' }), true)
    assert.equal(isConfigError({ statusCode: 500 }), false)
    assert.equal(isConfigError({ statusCode: 429 }), false)
    assert.equal(isConfigError(new Error('ECONNRESET')), false)
    assert.equal(isConfigError(null), false)

    assert.equal(isTrustedEndpoint('https://api.fluxer.com/v1', 'https://fluxer.com', 'https:'), true)
    assert.equal(isTrustedEndpoint('https://fluxer.com/api', 'https://fluxer.com', 'https:'), true)
    assert.equal(isTrustedEndpoint('https://evilfluxer.com/api', 'https://fluxer.com', 'https:'), false)
    assert.equal(isTrustedEndpoint('http://api.fluxer.com/api', 'https://fluxer.com', 'https:'), false)
    assert.equal(isTrustedEndpoint('wss://gw.fluxer.com', 'https://fluxer.com', 'wss:'), true)

    // Valid discovery
    restoreFetch = stubFetch(
      async () =>
        new Response(
          JSON.stringify({
            // biome-ignore lint/style/useNamingConvention: Fluxer discovery schema
            api_code_version: 2,
            // biome-ignore lint/style/useNamingConvention: Fluxer discovery schema
            endpoints: { api_public: 'https://api.fluxer.com', media: 'https://media.fluxer.com' },
            // biome-ignore lint/style/useNamingConvention: Fluxer discovery schema
            features: { voice_enabled: true }
          }),
          { status: 200 }
        )
    )
    const info = await discoverInstance('https://fluxer.com')
    assert.deepEqual(info, {
      apiPublic: 'https://api.fluxer.com',
      media: 'https://media.fluxer.com',
      apiCodeVersion: 2,
      voiceEnabled: true
    })

    // 404 -> InstanceConfigError
    restoreFetch()
    restoreFetch = stubFetch(async () => new Response('not found', { status: 404 }))
    await assert.rejects(() => discoverInstance('https://fluxer.com'), InstanceConfigError)

    // 503 & 429 -> transient Error (NOT InstanceConfigError)
    for (const status of [408, 429, 503]) {
      restoreFetch()
      restoreFetch = stubFetch(async () => new Response('retry later', { status }))
      await assert.rejects(
        () => discoverInstance('https://fluxer.com'),
        (err: unknown) => err instanceof Error && !(err instanceof InstanceConfigError)
      )
    }

    // Untrusted api_public -> InstanceConfigError
    restoreFetch()
    restoreFetch = stubFetch(
      async () =>
        new Response(
          JSON.stringify({
            // biome-ignore lint/style/useNamingConvention: Fluxer discovery schema
            endpoints: { api_public: 'https://attacker.invalid/api' }
          }),
          { status: 200 }
        )
    )
    await assert.rejects(() => discoverInstance('https://fluxer.com'), InstanceConfigError)
  })
})

describe('Fluxer MentionCommand', () => {
  it('tokenizes mentions and ignores non-mentions or missing whitespace', () => {
    assert.equal(commandText('<@123> voice join', ''), undefined)
    assert.equal(commandText('<@123> voice join', '123'), 'voice join')
    assert.equal(commandText('  <@!123>   log unset ', '123'), 'log unset')
    assert.equal(commandText('<@123>', '123'), '')
    assert.equal(commandText('<@123>extra', '123'), undefined)
    assert.equal(isCommand('hello <@123>', '123'), false)
    assert.equal(isCommand('<@123> help', '123'), true)
  })

  it('parses valid commands, options, and returns helpful hints for invalid inputs', () => {
    assert.equal(parseCommand('not a command', '123'), undefined)
    assert.deepEqual(parseCommand('<@123>', '123'), { kind: 'help' })
    assert.deepEqual(parseCommand('<@123> help', '123'), { kind: 'help' })
    assert.deepEqual(parseCommand('<@123> voice join', '123'), { kind: 'command', name: 'voice.join' })
    assert.deepEqual(parseCommand('<@123> voice leave', '123'), { kind: 'command', name: 'voice.leave' })
    assert.deepEqual(parseCommand('<@123> voice tts enabled=on provider=xai voice_lang=en voice_name=eve message_lang=en_US', '123'), {
      kind: 'command',
      name: 'voice.tts',
      options: {
        enabled: true,
        provider: 'xai',
        // biome-ignore lint/style/useNamingConvention: command option name
        voice_lang: 'en',
        // biome-ignore lint/style/useNamingConvention: command option name
        voice_name: 'eve',
        // biome-ignore lint/style/useNamingConvention: command option name
        message_lang: 'en_US'
      }
    })
    assert.deepEqual(parseCommand('<@123> voice fallback set enabled=no', '123'), {
      kind: 'command',
      name: 'voice.fallback.set',
      options: { enabled: false }
    })
    assert.deepEqual(parseCommand('<@123> voice fallback reset', '123'), { kind: 'command', name: 'voice.fallback.reset' })
    assert.deepEqual(parseCommand('<@123> log set zh_TW', '123'), { kind: 'command', name: 'log.set', options: { language: 'zh_TW' } })
    assert.deepEqual(parseCommand('<@123> log unset', '123'), { kind: 'command', name: 'log.unset' })
    assert.deepEqual(parseCommand('<@123> log language en_US', '123'), { kind: 'command', name: 'log.language', options: { language: 'en_US' } })
    assert.deepEqual(parseCommand('<@123> refresh_cache', '123'), { kind: 'command', name: 'refresh_cache' })

    // Invalid cases
    assert.equal(parseCommand('<@123> bogus', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> voice join extra', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> voice tts badarg', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> voice tts unknown=1', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> voice tts provider=', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> voice tts enabled=maybe', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> voice fallback bad', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> log language', '123')?.kind, 'invalid')
    assert.equal(parseCommand('<@123> log set a b', '123')?.kind, 'invalid')

    const help = genHelpEmbed('@Bot', [['en_US', 'English']], ['xai'])
    assert.equal(help.title, 'VoiceLog commands')
    const invalidHelp = genHelpEmbed('@Bot', [], [], 'Unknown command "bogus"')
    assert.equal(invalidHelp.title, 'Invalid command')
    assert.match(invalidHelp.description ?? '', /Unknown command "bogus"/)
  })
})

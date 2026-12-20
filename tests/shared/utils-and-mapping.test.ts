import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { type Client as FluxerClient, type Message as FluxerMessage, GuildChannel, type GuildMember } from '@fluxerjs/core'
import type { Client as DiscordClient, Member as DiscordMember, Message as DiscordMessage, PossiblyUncachedTextableChannel, VoiceChannel } from '@projectdysnomia/dysnomia'
import { PlaybackQueue } from '../../src/Audio/PlaybackQueue'
import { isHttpsOrigin, validatePlatform } from '../../src/Config/PlatformValidation'
import {
  DISCORD_SCOPE,
  discordGuild,
  toChannelView as toDiscordChannelView,
  toDiscordEmbed,
  toMemberView as toDiscordMemberView,
  toMessageView as toDiscordMessageView
} from '../../src/Discord/Mapping'
import {
  fluxerGuild,
  toChannelView as toFluxerChannelView,
  toFluxerEmbed,
  toMemberView as toFluxerMemberView,
  toMessageView as toFluxerMessageView
} from '../../src/Fluxer/Mapping'
import { OggOpusDemuxer, opusSamples } from '../../src/Fluxer/Voice/OggOpus'
import { guildKeyString } from '../../src/Platform/Scope'
import { Lang } from '../../src/Shared/Lang'
import { writeAtomic } from '../../src/Shared/WriteAtomic'
import { silentLogger, withTempDir } from '../helpers'

function makeOggPage(segments: Buffer[], continued = false): Buffer {
  const lacing: number[] = []
  for (const seg of segments) {
    let remaining = seg.length
    while (remaining >= 255) {
      lacing.push(255)
      remaining -= 255
    }
    lacing.push(remaining)
  }
  const header = Buffer.alloc(27 + lacing.length)
  header.write('OggS', 0, 'ascii')
  header[5] = continued ? 1 : 0
  header[26] = lacing.length
  lacing.forEach((value, idx) => {
    header[27 + idx] = value
  })
  return Buffer.concat([header, ...segments])
}

function makeOggContinuedStartPage(payload: Buffer): Buffer {
  // Packet split across page boundary: lacing table ends with 255 (no terminating <255 byte)
  assert.equal(payload.length % 255, 0)
  const count = payload.length / 255
  const header = Buffer.alloc(27 + count)
  header.write('OggS', 0, 'ascii')
  header[26] = count
  header.fill(255, 27)
  return Buffer.concat([header, payload])
}

describe('PlaybackQueue', () => {
  it('plays in FIFO order, continues after failures/sync throws, enforces timeout, and clears pending items', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const played: string[] = []
    const queue = new PlaybackQueue((asset, signal) => {
      played.push(asset.path)
      if (asset.path === 'sync-throw') throw new Error('sync sink error')
      if (asset.path === 'reject') return Promise.reject(new Error('sink error'))
      if (asset.path === 'hang') {
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return Promise.resolve()
    }, 100)

    const p1 = queue.enqueue({ path: 'first', format: 'pcm' })
    const p2 = queue.enqueue({ path: 'sync-throw', format: 'pcm' })
    const p3 = queue.enqueue({ path: 'reject', format: 'pcm' })
    const p4 = queue.enqueue({ path: 'fourth', format: 'pcm' })
    assert.deepEqual(await Promise.all([p1, p2, p3, p4]), ['played', 'failed', 'failed', 'played'])
    assert.deepEqual(played, ['first', 'sync-throw', 'reject', 'fourth'])

    // Timeout settles to 'timeout' and advances to next item
    const pHang = queue.enqueue({ path: 'hang', format: 'pcm' })
    const pAfter = queue.enqueue({ path: 'after', format: 'pcm' })
    await Promise.resolve()
    t.mock.timers.tick(100)
    assert.deepEqual(await Promise.all([pHang, pAfter]), ['timeout', 'played'])

    // clear() cancels current and pending items
    const pCur = queue.enqueue({ path: 'hang', format: 'pcm' })
    const pPending = queue.enqueue({ path: 'queued', format: 'pcm' })
    await Promise.resolve()
    queue.clear()
    assert.deepEqual(await Promise.all([pCur, pPending]), ['cancelled', 'cancelled'])
  })
})

describe('PlatformValidation, Lang, WriteAtomic & Scope', () => {
  it('validates HTTPS origins and Fluxer platform configurations', () => {
    assert.equal(isHttpsOrigin('https://fluxer.app'), true)
    assert.equal(isHttpsOrigin('http://fluxer.app'), false)
    assert.equal(isHttpsOrigin('not-a-url'), false)

    const problems = validatePlatform(
      {
        discord: { enabled: true, botToken: 't', applicationID: '', publicKey: '', admins: [] },
        fluxer: [
          { id: 'Bad_ID', enabled: false, origin: 'http://insecure.example', botToken: '', admins: [], voice: false },
          { id: 'discord', enabled: true, origin: 'https://ok.example', botToken: '', admins: [], voice: false },
          { id: 'dup', enabled: false, origin: 'https://ok.example', botToken: 'tok', admins: [], voice: false },
          { id: 'dup', enabled: false, origin: 'https://ok.example', botToken: 'tok', admins: [], voice: false }
        ]
      },
      [0, 2, 3, 4]
    )
    assert.equal(
      problems.some((p) => p.includes('platform.fluxer[0].id')),
      true
    )
    assert.equal(
      problems.some((p) => p.includes('platform.fluxer[0].origin')),
      true
    )
    assert.equal(
      problems.some((p) => p.includes('platform.fluxer[2].id cannot be "discord"')),
      true
    )
    assert.equal(
      problems.some((p) => p.includes('platform.fluxer[2] is enabled but has no botToken')),
      true
    )
    assert.equal(
      problems.some((p) => p.includes('platform.fluxer[4].id "dup" is used twice')),
      true
    )
  })

  it('Lang loads locales from langs/ and falls back to en_US for unknown keys', () => {
    const lang = new Lang(silentLogger())
    assert.equal(lang.isExist('en_US'), true)
    assert.equal(lang.isExist('zh_TW'), true)
    assert.equal(lang.isExist('unknown_XX'), false)
    assert.equal(lang.entries().length >= 2, true)
    assert.deepEqual(lang.get('unknown_XX'), lang.get('en_US'))
  })

  it('writeAtomic writes files atomically and cleans up temp files on failure', async () => {
    await withTempDir(async (tempDir) => {
      const target = join(tempDir, 'hello.txt')
      await writeAtomic(target, 'first')
      await writeAtomic(target, new Uint8Array(Buffer.from('second')))
      assert.equal(readFileSync(target, 'utf-8'), 'second')
      assert.deepEqual(readdirSync(tempDir), ['hello.txt'])

      const missingParent = join(tempDir, 'no-such-dir', 'file.txt')
      await assert.rejects(() => writeAtomic(missingParent, 'boom'))
      assert.equal(existsSync(missingParent), false)
    })
  })

  it('guildKeyString formats composite platform:instanceId:guildId keys', () => {
    assert.equal(guildKeyString({ platform: 'discord', instanceId: 'discord', guildId: '123' }), 'discord:discord:123')
    assert.equal(guildKeyString({ platform: 'fluxer', instanceId: 'main', guildId: '123' }), 'fluxer:main:123')
  })
})

describe('Discord & Fluxer Mappings', () => {
  it('maps Discord members, channels, messages, and embeds', () => {
    assert.deepEqual(discordGuild('g1'), { ...DISCORD_SCOPE, guildId: 'g1' })

    const member = {
      id: 'u1',
      username: 'alice',
      nick: 'Ali',
      avatarURL: 'https://cdn.example/a.png',
      guild: { id: 'g1' }
    } as unknown as DiscordMember
    assert.deepEqual(toDiscordMemberView(member), {
      scope: discordGuild('g1'),
      userId: 'u1',
      username: 'alice',
      displayName: 'Ali',
      avatarUrl: 'https://cdn.example/a.png'
    })

    const channel = { id: 'vc1', name: 'Lounge', guild: { id: 'g1' } } as unknown as VoiceChannel
    assert.deepEqual(toDiscordChannelView(channel), { scope: discordGuild('g1'), channelId: 'vc1', name: 'Lounge' })

    const client = {
      user: { id: 'bot-1' },
      guilds: new Map([
        [
          'g1',
          {
            channels: new Map([['c1', { name: 'general' }]]),
            roles: new Map([['r1', { name: 'Mods' }]]),
            members: new Map([['u2', { nick: 'Bobby' }]])
          }
        ]
      ])
    } as unknown as DiscordClient

    const msg = {
      guildID: 'g1',
      channel: { id: 'c1' },
      author: { id: 'u1', username: 'alice', globalName: 'Alice' },
      member: { id: 'u1', nick: 'Ali' },
      timestamp: 42,
      content: 'hello',
      poll: {},
      attachments: new Map([['a1', {}]]),
      stickerItems: [{ name: 'wave' }],
      messageSnapshots: [],
      channelMentions: ['c1'],
      roleMentions: ['r1'],
      mentions: [{ id: 'u2', username: 'bob', globalName: 'Bob' }],
      // biome-ignore lint/style/useNamingConvention: Dysnomia field name
      activity: { type: 6, name_override: 'Hollow Knight' }
    } as unknown as DiscordMessage<PossiblyUncachedTextableChannel>

    const view = toDiscordMessageView(client, msg)
    assert.equal(view.authorName, 'Ali')
    assert.equal(view.fromSelf, false)
    assert.equal(view.hasPoll, true)
    assert.equal(view.attachmentCount, 1)
    assert.deepEqual(view.stickerNames, ['wave'])
    assert.deepEqual(view.channelMentions, [{ id: 'c1', name: 'general' }])
    assert.deepEqual(view.roleMentions, [{ id: 'r1', name: 'Mods' }])
    assert.deepEqual(view.userMentions, [{ id: 'u2', name: 'Bobby' }])
    assert.deepEqual(view.streamRequest, { name: 'Hollow Knight' })

    assert.deepEqual(toDiscordEmbed({ title: 'T', description: 'D', author: { name: '@a', iconUrl: 'https://i' } }), {
      title: 'T',
      description: 'D',
      // biome-ignore lint/style/useNamingConvention: Discord field name
      author: { name: '@a', icon_url: 'https://i' }
    })
    assert.deepEqual(toDiscordEmbed({ title: 'NoAuthor' }), { title: 'NoAuthor' })
  })

  it('maps Fluxer members, channels, messages, and embeds', () => {
    const scope = { platform: 'fluxer' as const, instanceId: 'main' }
    const guildKey = fluxerGuild(scope, 'g1')
    assert.deepEqual(guildKey, { platform: 'fluxer', instanceId: 'main', guildId: 'g1' })

    const member = {
      id: 'u1',
      guild: { id: 'g1' },
      displayName: 'Alice',
      user: { username: 'alice' },
      displayAvatarURL: () => 'https://media.example/u1.png'
    } as unknown as GuildMember
    assert.deepEqual(toFluxerMemberView(scope, member), {
      scope: guildKey,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      avatarUrl: 'https://media.example/u1.png'
    })

    const chOk = Object.assign(Object.create(GuildChannel.prototype), { id: 'c1', guildId: 'g1', name: 'Voice 1' })
    const chOtherGuild = Object.assign(Object.create(GuildChannel.prototype), { id: 'c2', guildId: 'g2', name: 'Other' })
    const client = {
      user: { id: 'bot-1' },
      channels: new Map([
        ['c1', chOk],
        ['c2', chOtherGuild]
      ]),
      guilds: new Map([
        [
          'g1',
          {
            roles: new Map([['r1', { name: 'Admin' }]]),
            members: new Map([['u2', { nick: 'Bobby', user: { username: 'bob', globalName: 'Bob' } }]])
          }
        ]
      ])
    } as unknown as FluxerClient

    assert.deepEqual(toFluxerChannelView(client, guildKey, 'c1'), { scope: guildKey, channelId: 'c1', name: 'Voice 1' })
    assert.equal(toFluxerChannelView(client, guildKey, 'c2'), undefined)
    assert.equal(toFluxerChannelView(client, guildKey, 'missing'), undefined)

    const fMsg = {
      channelId: 'c1',
      author: { id: 'u1', username: 'alice', globalName: 'Alice' },
      member: { nick: null },
      createdAt: new Date(1000),
      content: 'see <#12345> and <#c1>',
      attachments: new Map([['a1', {}]]),
      stickers: [{ name: 'hi' }],
      messageSnapshots: [
        {
          content: 'fwd',
          createdAt: new Date(500),
          attachments: [],
          stickers: [],
          mentionRoles: ['r1'],
          mentionUserIds: ['u2', 'unknown']
        }
      ],
      mentionRoles: ['r1'],
      mentions: [{ id: 'u2', username: 'bob', globalName: 'Bob' }]
    } as unknown as FluxerMessage

    const view = toFluxerMessageView(client, guildKey, fMsg)
    assert.equal(view.authorName, 'Alice')
    assert.equal(view.hasPoll, false)
    assert.equal(view.forwarded.length, 1)
    assert.deepEqual(view.forwarded[0].userMentions, [{ id: 'u2', name: 'Bobby' }])
    assert.deepEqual(view.userMentions, [{ id: 'u2', name: 'Bobby' }])
    assert.deepEqual(view.roleMentions, [{ id: 'r1', name: 'Admin' }])

    assert.deepEqual(toFluxerEmbed({ title: 'T' }), { title: 'T', description: null })
    assert.deepEqual(toFluxerEmbed({ title: 'T', description: 'D', author: { name: '@a', iconUrl: 'https://i' } }), {
      title: 'T',
      description: 'D',
      // biome-ignore lint/style/useNamingConvention: Fluxer field name
      author: { name: '@a', icon_url: 'https://i' }
    })
  })
})

describe('Fluxer OggOpusDemuxer & opusSamples', () => {
  it('demuxes Ogg Opus pages across chunk and page boundaries, drops headers, and rejects invalid headers', () => {
    const demuxer = new OggOpusDemuxer()
    const head = makeOggPage([Buffer.from('OpusHead')])
    const tags = makeOggPage([Buffer.from('OpusTags')])
    const pkt1 = Buffer.from([0xfc, 0x01, 0x02])
    const pkt2Part1 = Buffer.alloc(255, 0xaa)
    const pkt2Part2 = Buffer.from([0xbb, 0xcc])
    const page1 = makeOggPage([pkt1])
    const page2a = makeOggContinuedStartPage(pkt2Part1)
    const page2b = makeOggPage([pkt2Part2], true)

    const stream = Buffer.concat([head, tags, page1, page2a, page2b])
    const extracted: Buffer[] = []
    // Feed in small uneven chunks to exercise partial buffering
    for (let i = 0; i < stream.length; i += 7) {
      extracted.push(...demuxer.push(stream.subarray(i, i + 7)))
    }

    assert.equal(extracted.length, 2)
    assert.deepEqual(extracted[0], pkt1)
    assert.deepEqual(extracted[1], Buffer.concat([pkt2Part1, pkt2Part2]))

    // Continued page without prior partial drops its first packet
    const midDemuxer = new OggOpusDemuxer()
    const continuedFirst = makeOggPage([Buffer.from('orphan'), Buffer.from('OpusHead'), Buffer.from('OpusTags'), Buffer.from('real')], true)
    assert.deepEqual(midDemuxer.push(continuedFirst), [Buffer.from('real')])

    // Invalid capture pattern throws
    assert.throws(() => new OggOpusDemuxer().push(Buffer.alloc(30, 0x00)), /Not an Ogg page/)
  })

  it('computes 48kHz samples from Opus TOC bytes across SILK, Hybrid, CELT, and frame codes', () => {
    // config=0 (SILK 10ms), code=0 (1 frame) -> 480
    assert.equal(opusSamples(Buffer.from([0 << 3])), 480)
    // config=1 (SILK 20ms), code=1 (2 frames) -> 1920
    assert.equal(opusSamples(Buffer.from([(1 << 3) | 1])), 1920)
    // config=13 (Hybrid 20ms), code=0 (1 frame) -> 960
    assert.equal(opusSamples(Buffer.from([13 << 3])), 960)
    // config=16 (CELT 2.5ms), code=3 (variable, count=4) -> 2.5 * 48 * 4 = 480
    assert.equal(opusSamples(Buffer.from([(16 << 3) | 3, 4])), 480)
    // config=19 (CELT 20ms), code=0 (1 frame) -> 960
    assert.equal(opusSamples(Buffer.from([19 << 3])), 960)
  })
})

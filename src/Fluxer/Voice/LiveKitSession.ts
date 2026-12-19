// One LiveKit signaling session (the /rtc websocket) with werift peers, publishing one stereo Opus track.
// Adapted from james58899/MusicBot (branch fluxer, Component/FluxerVoice.ts, MIT): Opus packets are sent as RTP
// as they are, without decoding or re-encoding. Playback only: nothing is subscribed to.

import { EventEmitter } from 'node:events'
import { BlockList, isIP } from 'node:net'
import {
  AddTrackRequest,
  DataPacket,
  DataPacket_Kind,
  DisconnectReason,
  LeaveRequest,
  LeaveRequest_Action,
  MuteTrackRequest,
  Ping,
  SessionDescription,
  SignalRequest,
  SignalResponse,
  SignalTarget,
  TrackSource,
  TrackType,
  TrickleRequest,
  UserPacket
} from '@livekit/protocol'
import type { ILogObj, Logger } from 'tslog'
import { MediaStream, MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, type RtpPacket } from 'werift'
import WebSocket from 'ws'

const STEP_TIMEOUT_MS = 20 * 1000
// LiveKit drops packets until a listener's downtrack is bound; playback waits for that, this long at most
const LISTENER_WAIT_MS = 5 * 1000

type SignalCase = NonNullable<SignalResponse['message']['case']>
type SignalValue<K extends SignalCase> = Extract<SignalResponse['message'], { case: K }>['value']

export const ERR_SESSION_LOST = new Error('Voice session lost')

// Fluxer clients only screen share in H264/VP9/VP8 while any participant has not said what it can decode.
// The bot subscribes to nothing, so it claims every codec (payload types and priorities are the client's fixed table).
const CODEC_ADVERTISEMENT = new DataPacket({
  kind: DataPacket_Kind.RELIABLE,
  value: {
    case: 'user',
    value: new UserPacket({
      topic: 'fluxer.rtc.codec-negotiation.v1',
      payload: Buffer.from(
        JSON.stringify({
          op: 1,
          d: {
            protocol: 'livekit',
            data: { mode: 'livekit-sfu' },
            codecs: [
              // biome-ignore lint/style/useNamingConvention: Fluxer field names
              { name: 'opus', type: 'audio', payload_type: 120, priority: 1000, encode: true, decode: true },
              ...['AV1', 'H265', 'H264', 'VP9', 'VP8'].map((name, i) => ({
                name,
                type: 'video',
                // biome-ignore lint/style/useNamingConvention: Fluxer field name
                payload_type: [101, 105, 103, 109, 107][i],
                // biome-ignore lint/style/useNamingConvention: Fluxer field name
                rtx_payload_type: [102, 106, 104, 110, 108][i],
                priority: 5000 - i * 1000,
                encode: false,
                decode: true
              }))
            ],
            // biome-ignore lint/style/useNamingConvention: Fluxer field name
            rtc_connection_id: null,
            experiments: []
          }
        })
      )
    })
  }
}).toBinary()

// LiveKit's websocket URL for an endpoint from Voice Server Update; the path is kept (self-hosted: e.g. /livekit)
function parseEndpoint(endpoint: string) {
  return new URL(/^[a-z]+:\/\//i.test(endpoint) ? endpoint : `wss://${endpoint}`)
}

// A scheme-less endpoint is wss://
export function isTlsEndpoint(endpoint: string) {
  try {
    return ['wss:', 'https:'].includes(parseEndpoint(endpoint).protocol)
  } catch {
    return false
  }
}

// Loopback, private, link-local and unspecified addresses: an instance must not point the bot's host at its own network
const PRIVATE_ADDRESSES = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16]
] as const) {
  PRIVATE_ADDRESSES.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10]
] as const) {
  PRIVATE_ADDRESSES.addSubnet(network, prefix, 'ipv6')
}

// An IP written in the endpoint, or localhost (always loopback, RFC 6761). Other host names are not resolved, as a check
// before connecting would not stop DNS rebinding anyway
export function isPrivateEndpoint(endpoint: string) {
  let host: string
  try {
    // Without IPv6 brackets, nor the trailing dot of a fully qualified name (localhost., 127.0.0.1.)
    host = parseEndpoint(endpoint)
      .hostname.replace(/^\[(.*)\]$/, '$1')
      .replace(/\.$/, '')
  } catch {
    return false
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const family = isIP(host)
  return family !== 0 && PRIVATE_ADDRESSES.check(host, family === 4 ? 'ipv4' : 'ipv6')
}

export function signalUrl(endpoint: string, token: string) {
  const url = parseEndpoint(endpoint)
  url.protocol = url.protocol === 'http:' || url.protocol === 'ws:' ? 'ws:' : 'wss:'
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/rtc`
  url.search = new URLSearchParams({
    // biome-ignore lint/style/useNamingConvention: LiveKit query parameter
    access_token: token,
    // biome-ignore lint/style/useNamingConvention: LiveKit query parameter
    auto_subscribe: '0',
    sdk: 'js',
    version: '2.23.0',
    protocol: '16',
    // biome-ignore lint/style/useNamingConvention: LiveKit query parameter
    adaptive_stream: '0'
  }).toString()
  return url
}

/**
 * @emits lost(fatal: boolean, reason: string) - the session ended; fatal when the server removed the bot for good (once)
 * @emits token(token: string) - a refreshed access token, for reconnecting
 */
export class LiveKitSession extends EventEmitter {
  public lost = false
  // True once someone can hear the track, or after LISTENER_WAIT_MS
  public heard = false
  private ws: WebSocket | undefined
  private pub: RTCPeerConnection | undefined
  private sub: RTCPeerConnection | undefined
  private data: ReturnType<RTCPeerConnection['createDataChannel']> | undefined
  private track = new MediaStreamTrack({ kind: 'audio' })
  private trackSid: string | undefined
  private identity: string | undefined
  // The server removed the track (microphone permission revoked: a Fluxer server mute); a new one is published once allowed
  private unpublished = false
  private republishing = false
  private offerId = 0
  private pingTimer: NodeJS.Timeout | undefined
  private listenerTimer: NodeJS.Timeout | undefined
  private waiters = new Map<SignalCase, { filter(value: unknown): boolean; resolve(value: unknown): void }>()
  // Signals handled one after another, see open()
  private signals: Promise<void> = Promise.resolve()
  private endpoint: string
  private token: string
  private logger: Logger<ILogObj>

  constructor(endpoint: string, token: string, logger: Logger<ILogObj>) {
    super()
    this.endpoint = endpoint
    this.token = token
    this.logger = logger
  }

  // Resolves once the track is published and the publisher peer is connected
  public async open() {
    // The ws package, not Node's WebSocket: Node's drops the server's last "leave" before the close
    const ws = new WebSocket(signalUrl(this.endpoint, this.token))
    this.ws = ws
    ws.on('message', (data: Buffer) => {
      const response = SignalResponse.fromBinary(data)
      // Waiters at once: a signal being handled may wait for a later one (republish waits for trackPublished)
      this.resolveWaiter(response)
      // The rest in order, so a trickle never reaches a peer before the description it belongs to
      this.signals = this.signals
        .then(() => this.onSignal(response))
        .catch((error) => {
          this.logger.error('LiveKit signal failed:', error)
        })
    })
    ws.on('close', (code, reason) => this.markLost(false, `signal socket closed (${code} ${reason.toString()})`))
    ws.on('error', (error) => this.logger.warn(`LiveKit signal socket error: ${error.message}`))

    const join = await this.wait('join')
    this.identity = join.participant?.identity
    const iceServers = join.iceServers.map((server) => ({ urls: server.urls[0], username: server.username || undefined, credential: server.credential || undefined }))
    const codecs = {
      audio: [new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48000, channels: 2, parameters: 'minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1' })],
      video: []
    }
    this.pub = this.createPeer({ iceServers, codecs }, SignalTarget.PUBLISHER)
    this.sub = this.createPeer({ iceServers, codecs }, SignalTarget.SUBSCRIBER)
    this.pingTimer = setInterval(() => this.send({ case: 'pingReq', value: new Ping({ timestamp: BigInt(Date.now()) }) }), (join.pingInterval || 5) * 1000)

    this.data = this.pub.createDataChannel('_reliable')
    this.data.onopen = () => this.advertiseCodecs()
    const pub = this.pub
    // One track for the whole session: listeners stay subscribed between announcements
    await this.publishTrack(pub)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LiveKit: publisher did not connect')), STEP_TIMEOUT_MS)
      const { unSubscribe } = pub.connectionStateChange.subscribe((state) => {
        if (state !== 'connected') return
        clearTimeout(timer)
        unSubscribe()
        resolve()
      })
      this.once('lost', () => {
        clearTimeout(timer)
        reject(ERR_SESSION_LOST)
      })
    })
    this.listenerTimer = setTimeout(() => this.markHeard(), LISTENER_WAIT_MS)
  }

  // Adds this.track to the publisher and sends the offer for it
  private async publishTrack(pub: RTCPeerConnection) {
    pub.addTrack(this.track, new MediaStream([this.track]))
    const cid = this.track.id
    const published = this.wait('trackPublished', (value) => value.cid === cid)
    this.send({
      case: 'addTrack',
      value: new AddTrackRequest({ cid, name: 'voicelog', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, stereo: true, disableDtx: true, disableRed: true })
    })
    const { track } = await published
    this.trackSid = track?.sid
    this.wait('trackSubscribed', (value) => value.trackSid === track?.sid)
      .then(() => this.markHeard())
      .catch(() => undefined)

    await pub.setLocalDescription(await pub.createOffer())
    this.send({ case: 'offer', value: new SessionDescription({ type: 'offer', sdp: pub.localDescription?.sdp ?? '', id: ++this.offerId }) })
  }

  // The removed track's transceiver cannot carry a new track (the server already saw its media), so a new one is added
  private async republish() {
    const pub = this.pub
    if (!pub || this.republishing) return
    this.republishing = true
    this.unpublished = false
    try {
      const sender = pub.getSenders().find((s) => s.track === this.track)
      if (sender) pub.removeTrack(sender)
      this.track = new MediaStreamTrack({ kind: 'audio' })
      await this.publishTrack(pub)
      if (this.lost) return
      clearTimeout(this.listenerTimer)
      this.listenerTimer = setTimeout(() => this.markHeard(), LISTENER_WAIT_MS)
      this.logger.info('Microphone allowed again, track republished')
    } catch (error) {
      this.unpublished = true // retried on the next participant update
      throw error
    } finally {
      this.republishing = false
    }
  }

  public write(packet: RtpPacket) {
    this.track.writeRtp(packet)
  }

  // sendLeave: tell the server the bot left on purpose; otherwise it keeps the participant for a resume
  public close(sendLeave: boolean) {
    this.lost = true
    clearInterval(this.pingTimer)
    clearTimeout(this.listenerTimer)
    if (sendLeave) this.send({ case: 'leave', value: new LeaveRequest({ reason: DisconnectReason.CLIENT_INITIATED }) })
    this.ws?.removeAllListeners('close')
    this.ws?.close()
    this.pub?.close().catch(() => undefined)
    this.sub?.close().catch(() => undefined)
  }

  // Data messages are not replayed to people who join later, so this is sent again on every participant update
  private advertiseCodecs() {
    if (this.data?.readyState === 'open') this.data.send(Buffer.from(CODEC_ADVERTISEMENT))
  }

  private markHeard() {
    clearTimeout(this.listenerTimer)
    this.heard = true
  }

  private markLost(fatal: boolean, reason: string) {
    if (this.lost) return
    this.lost = true
    this.emit('lost', fatal, reason)
  }

  private createPeer(config: ConstructorParameters<typeof RTCPeerConnection>[0], target: SignalTarget) {
    const peer = new RTCPeerConnection(config)
    peer.onIceCandidate.subscribe((candidate) => {
      if (candidate) this.send({ case: 'trickle', value: new TrickleRequest({ candidateInit: JSON.stringify(candidate.toJSON()), target }) })
    })
    peer.connectionStateChange.subscribe((state) => {
      if (state === 'failed' || state === 'closed') this.markLost(false, `${SignalTarget[target]} peer ${state}`)
    })
    return peer
  }

  private send(message: SignalRequest['message']) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(new SignalRequest({ message }).toBinary())
  }

  private wait<K extends SignalCase>(kind: K, filter: (value: SignalValue<K>) => boolean = () => true): Promise<SignalValue<K>> {
    return new Promise<unknown>((resolve, reject) => {
      // Removed however the wait ends, so republishing does not pile up 'lost' listeners
      const onLost = () => {
        clearTimeout(timer)
        reject(ERR_SESSION_LOST)
      }
      const timer = setTimeout(() => {
        this.off('lost', onLost)
        reject(new Error(`LiveKit: timed out waiting for ${kind}`))
      }, STEP_TIMEOUT_MS)
      this.once('lost', onLost)
      this.waiters.set(kind, {
        filter: (value) => filter(value as SignalValue<K>),
        resolve: (value) => {
          clearTimeout(timer)
          this.off('lost', onLost)
          resolve(value)
        }
      })
    }) as Promise<SignalValue<K>>
  }

  private resolveWaiter({ message }: SignalResponse) {
    if (!message.case) return
    const waiter = this.waiters.get(message.case)
    if (waiter?.filter(message.value)) {
      this.waiters.delete(message.case)
      waiter.resolve(message.value)
    }
  }

  private async onSignal({ message }: SignalResponse) {
    switch (message.case) {
      // The server opens the subscriber session; nothing is subscribed, but it must be answered
      case 'offer': {
        const sub = this.sub
        if (!sub) return
        await sub.setRemoteDescription({ type: 'offer', sdp: message.value.sdp })
        await sub.setLocalDescription(await sub.createAnswer())
        this.send({ case: 'answer', value: new SessionDescription({ type: 'answer', sdp: sub.localDescription?.sdp ?? '', id: message.value.id }) })
        break
      }
      case 'answer':
        await this.pub?.setRemoteDescription({ type: 'answer', sdp: message.value.sdp })
        break
      case 'trickle': {
        const peer = message.value.target === SignalTarget.PUBLISHER ? this.pub : this.sub
        await peer?.addIceCandidate(JSON.parse(message.value.candidateInit))
        break
      }
      case 'update': {
        this.advertiseCodecs()
        // A Fluxer server mute mutes the track and sets the server_mute attribute. Lifting it only removes the attribute:
        // the client unmutes its own track.
        const self = message.value.participants.find((participant) => participant.identity === this.identity)
        if (self && !self.attributes.server_mute && self.tracks.some((track) => track.sid === this.trackSid && track.muted)) {
          this.logger.info('Server mute lifted, unmuting the track')
          this.send({ case: 'mute', value: new MuteTrackRequest({ sid: this.trackSid, muted: false }) })
        }
        // An empty source list allows every source
        const sources = self?.permission?.canPublishSources
        if (this.unpublished && !this.republishing && self?.permission?.canPublish && (!sources?.length || sources.includes(TrackSource.MICROPHONE))) {
          // Run off the signal chain so waiting for trackPublished does not stall leave, refreshToken, or trickle
          this.republish().catch((error) => {
            if (!this.lost) this.logger.error('LiveKit republish failed:', error)
          })
        }
        break
      }
      case 'trackUnpublished':
        if (message.value.trackSid !== this.trackSid) break
        this.logger.info('The voice server removed the track (microphone permission revoked)')
        this.trackSid = undefined
        this.heard = false
        this.unpublished = true
        break
      case 'refreshToken':
        this.token = message.value
        this.emit('token', message.value)
        break
      case 'leave':
        // DISCONNECT without canReconnect: removed for good (kicked, room closed); otherwise reconnect
        this.markLost(
          message.value.action === LeaveRequest_Action.DISCONNECT && !message.value.canReconnect,
          `server leave (action ${LeaveRequest_Action[message.value.action]}, reason ${DisconnectReason[message.value.reason]})`
        )
        break
    }
  }
}

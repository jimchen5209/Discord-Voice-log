import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import {
  DisconnectReason,
  JoinResponse,
  LeaveRequest,
  LeaveRequest_Action,
  ParticipantInfo,
  ParticipantPermission,
  ParticipantUpdate,
  SessionDescription,
  SignalRequest,
  SignalResponse,
  SignalTarget,
  TrackInfo,
  TrackPublishedResponse,
  TrackSource,
  TrackSubscribed,
  TrackUnpublishedResponse,
  TrickleRequest
} from '@livekit/protocol'
import { RtpHeader, RtpPacket } from 'werift'
import { type WebSocket, WebSocketServer } from 'ws'
import { ERR_SESSION_LOST, isTlsEndpoint, LiveKitSession, signalUrl } from '../../src/Fluxer/Voice/LiveKitSession'
import { silentLogger } from '../helpers'

interface FakePeer {
  senders: { track: unknown }[]
  dataChannel?: { readyState: string; onopen?: () => void; sent: Buffer[]; send(data: Buffer): void }
  stateListeners: ((state: string) => void)[]
  iceListeners: ((candidate: { toJSON(): object }) => void)[]
  remoteDescriptions: { type: string; sdp: string }[]
  iceCandidates: unknown[]
  localDescription?: { type: string; sdp: string }
  closed: boolean
  emitState(state: string): void
  emitIce(candidate: object): void
  addTrack(track: unknown): void
  removeTrack(sender: { track: unknown }): void
  getSenders(): { track: unknown }[]
  createDataChannel(): FakePeer['dataChannel']
  createOffer(): Promise<{ type: string; sdp: string }>
  createAnswer(): Promise<{ type: string; sdp: string }>
  setLocalDescription(desc: { type: string; sdp: string }): Promise<void>
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<void>
  addIceCandidate(candidate: unknown): Promise<void>
  connectionStateChange: { subscribe(fn: (state: string) => void): { unSubscribe(): void } }
  onIceCandidate: { subscribe(fn: (c: { toJSON(): object }) => void): { unSubscribe(): void } }
  close(): Promise<void>
}

function makeFakePeer(): FakePeer {
  const peer: FakePeer = {
    senders: [],
    stateListeners: [],
    iceListeners: [],
    remoteDescriptions: [],
    iceCandidates: [],
    closed: false,
    emitState(state) {
      for (const fn of [...peer.stateListeners]) fn(state)
    },
    emitIce(candidate) {
      for (const fn of [...peer.iceListeners]) fn({ toJSON: () => candidate })
    },
    addTrack(track) {
      peer.senders.push({ track })
    },
    removeTrack(sender) {
      const idx = peer.senders.indexOf(sender)
      if (idx >= 0) peer.senders.splice(idx, 1)
    },
    getSenders() {
      return [...peer.senders]
    },
    createDataChannel() {
      const sent: Buffer[] = []
      peer.dataChannel = {
        readyState: 'open',
        sent,
        send(data: Buffer) {
          sent.push(data)
        }
      }
      return peer.dataChannel
    },
    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\no=pub-offer\r\n' }
    },
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\no=sub-answer\r\n' }
    },
    async setLocalDescription(desc) {
      peer.localDescription = desc
    },
    async setRemoteDescription(desc) {
      peer.remoteDescriptions.push(desc)
    },
    async addIceCandidate(candidate) {
      peer.iceCandidates.push(candidate)
    },
    connectionStateChange: {
      subscribe(fn) {
        peer.stateListeners.push(fn)
        return {
          unSubscribe() {
            const idx = peer.stateListeners.indexOf(fn)
            if (idx >= 0) peer.stateListeners.splice(idx, 1)
          }
        }
      }
    },
    onIceCandidate: {
      subscribe(fn) {
        peer.iceListeners.push(fn)
        return {
          unSubscribe() {
            const idx = peer.iceListeners.indexOf(fn)
            if (idx >= 0) peer.iceListeners.splice(idx, 1)
          }
        }
      }
    },
    async close() {
      peer.closed = true
    }
  }
  return peer
}

async function withLoopbackServer(onConnection: (ws: WebSocket, reqUrl: string) => void, fn: (endpoint: string) => Promise<void>) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const sockets = new Set<WebSocket>()
  wss.on('connection', (ws, req) => {
    sockets.add(ws)
    ws.on('close', () => sockets.delete(ws))
    onConnection(ws, req.url ?? '')
  })
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo
  try {
    await fn(`ws://127.0.0.1:${port}`)
  } finally {
    for (const ws of sockets) ws.terminate()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }
}

function sendSignal(ws: WebSocket, message: SignalResponse['message']) {
  ws.send(new SignalResponse({ message }).toBinary())
}

describe('LiveKitSession URL helpers & protobuf signaling', () => {
  it('validates isTlsEndpoint and builds signalUrl with /rtc path and query parameters', () => {
    assert.equal(isTlsEndpoint('wss://voice.fluxer.com'), true)
    assert.equal(isTlsEndpoint('https://voice.fluxer.com/livekit'), true)
    assert.equal(isTlsEndpoint('voice.fluxer.com'), true)
    assert.equal(isTlsEndpoint('ws://127.0.0.1:7880'), false)
    assert.equal(isTlsEndpoint('http://voice.fluxer.com'), false)
    assert.equal(isTlsEndpoint('not a url ://'), false)

    const wssUrl = signalUrl('https://voice.fluxer.com/livekit/', 'tok-123')
    assert.equal(wssUrl.protocol, 'wss:')
    assert.equal(wssUrl.pathname, '/livekit/rtc')
    assert.equal(wssUrl.searchParams.get('access_token'), 'tok-123')
    assert.equal(wssUrl.searchParams.get('auto_subscribe'), '0')

    const wsUrl = signalUrl('http://127.0.0.1:7880', 'tok-456')
    assert.equal(wsUrl.protocol, 'ws:')
    assert.equal(wsUrl.pathname, '/rtc')
  })

  it('rejects open() with ERR_SESSION_LOST if the signaling socket closes before JoinResponse', async () => {
    await withLoopbackServer(
      (ws) => {
        ws.close(1011, 'server shutting down')
      },
      async (endpoint) => {
        const session = new LiveKitSession(endpoint, 'tok-secret', silentLogger())
        const lostEvents: Array<{ fatal: boolean; reason: string }> = []
        session.on('lost', (fatal: boolean, reason: string) => lostEvents.push({ fatal, reason }))
        await assert.rejects(
          () => session.open(),
          (err: unknown) => err === ERR_SESSION_LOST
        )
        assert.equal(lostEvents.length, 1)
        assert.equal(lostEvents[0].fatal, false)
        assert.match(lostEvents[0].reason, /1011/)
        session.close(false)
      }
    )
  })

  it('completes open() handshake, handles signals (offer/answer/trickle/mute/republish/refreshToken), and sends LeaveRequest on close(true)', async () => {
    const receivedRequests: SignalRequest['message'][] = []
    let serverWs: WebSocket | undefined
    let trackCount = 0
    let connectedUrl = ''

    await withLoopbackServer(
      (ws, reqUrl) => {
        serverWs = ws
        connectedUrl = reqUrl
        ws.on('message', (data: Buffer) => {
          const req = SignalRequest.fromBinary(data)
          receivedRequests.push(req.message)
          if (req.message.case === 'addTrack') {
            const sid = `TR_${++trackCount}`
            sendSignal(ws, {
              case: 'trackPublished',
              value: new TrackPublishedResponse({ cid: req.message.value.cid, track: new TrackInfo({ sid }) })
            })
          }
        })
        sendSignal(ws, {
          case: 'join',
          value: new JoinResponse({
            participant: new ParticipantInfo({ identity: 'bot-identity' }),
            pingInterval: 60
          })
        })
      },
      async (endpoint) => {
        const peers: FakePeer[] = []
        const session = new LiveKitSession(endpoint, 'initial-secret-token', silentLogger())
        ;(session as unknown as { createPeer: (cfg: unknown, target: SignalTarget) => FakePeer }).createPeer = (_cfg, target) => {
          const peer = makeFakePeer()
          peers.push(peer)
          peer.onIceCandidate.subscribe((candidate) => {
            ;(session as unknown as { send: (m: SignalRequest['message']) => void }).send({
              case: 'trickle',
              value: new TrickleRequest({ candidateInit: JSON.stringify(candidate.toJSON()), target })
            })
          })
          return peer
        }

        const tokens: string[] = []
        const lostEvents: Array<{ fatal: boolean; reason: string }> = []
        session.on('token', (tok: string) => tokens.push(tok))
        session.on('lost', (fatal: boolean, reason: string) => lostEvents.push({ fatal, reason }))

        const opening = session.open()
        // Wait until publisher peer is created and offer is sent, then mark publisher connected
        for (let i = 0; i < 50 && !receivedRequests.some((m) => m.case === 'offer'); i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.match(connectedUrl, /\/rtc\?/)
        const [pub, sub] = peers
        pub.dataChannel?.onopen?.()
        assert.equal(pub.dataChannel?.sent.length, 1)
        pub.emitState('connected')
        await opening

        // Exercise trackSubscribed -> heard = true
        assert.ok(serverWs)
        sendSignal(serverWs, { case: 'trackSubscribed', value: new TrackSubscribed({ trackSid: 'TR_1' }) })
        // Exercise server answer, offer (subscriber), trickle, and refreshToken
        sendSignal(serverWs, { case: 'answer', value: new SessionDescription({ type: 'answer', sdp: 'v=0\r\no=srv-answer\r\n', id: 1 }) })
        sendSignal(serverWs, { case: 'offer', value: new SessionDescription({ type: 'offer', sdp: 'v=0\r\no=srv-offer\r\n', id: 2 }) })
        sendSignal(serverWs, { case: 'trickle', value: new TrickleRequest({ candidateInit: JSON.stringify({ candidate: 'cand-1' }), target: SignalTarget.PUBLISHER }) })
        sendSignal(serverWs, { case: 'refreshToken', value: 'refreshed-secret-token' })
        // Server mute lifted -> sends mute: false
        sendSignal(serverWs, {
          case: 'update',
          value: new ParticipantUpdate({
            participants: [
              new ParticipantInfo({
                identity: 'bot-identity',
                attributes: {},
                tracks: [new TrackInfo({ sid: 'TR_1', muted: true })]
              })
            ]
          })
        })
        // Track unpublished + permission restored -> republish creates TR_2
        sendSignal(serverWs, { case: 'trackUnpublished', value: new TrackUnpublishedResponse({ trackSid: 'TR_1' }) })
        sendSignal(serverWs, {
          case: 'update',
          value: new ParticipantUpdate({
            participants: [
              new ParticipantInfo({
                identity: 'bot-identity',
                permission: new ParticipantPermission({ canPublish: true, canPublishSources: [TrackSource.MICROPHONE] })
              })
            ]
          })
        })

        for (let i = 0; i < 50 && trackCount < 2; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.equal(session.heard, false) // reset on trackUnpublished
        assert.equal(pub.remoteDescriptions[0]?.type, 'answer')
        assert.equal(sub.remoteDescriptions[0]?.type, 'offer')
        assert.equal(pub.iceCandidates.length, 1)
        assert.deepEqual(tokens, ['refreshed-secret-token'])
        assert.equal(
          receivedRequests.some((m) => m.case === 'answer'),
          true
        )
        assert.equal(
          receivedRequests.some((m) => m.case === 'mute' && m.value.muted === false),
          true
        )
        assert.equal(trackCount, 2)
        // Resolve TR_2's trackSubscribed wait so its 20s STEP_TIMEOUT_MS timer clears before close(true)
        sendSignal(serverWs, { case: 'trackSubscribed', value: new TrackSubscribed({ trackSid: 'TR_2' }) })
        for (let i = 0; i < 50 && !session.heard; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.equal(session.heard, true)

        // write() forwards RTP packet without throwing
        session.write(new RtpPacket(new RtpHeader({ payloadType: 111, sequenceNumber: 1, timestamp: 960 }), Buffer.from([0xf8, 0xff, 0xfe])))

        // close(true) sends LeaveRequest and does NOT emit 'lost'
        session.close(true)
        for (let i = 0; i < 50 && !receivedRequests.some((m) => m.case === 'leave'); i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.equal(
          receivedRequests.some((m) => m.case === 'leave'),
          true
        )
        assert.equal(lostEvents.length, 0)
        assert.equal(pub.closed, true)
        assert.equal(sub.closed, true)
      }
    )
  })

  it('distinguishes fatal vs non-fatal LeaveRequest and emits lost at most once', async () => {
    const logger = silentLogger()
    const fatalSession = new LiveKitSession('wss://voice.fluxer.com', 'tok', logger)
    const fatalEvents: Array<{ fatal: boolean; reason: string }> = []
    fatalSession.on('lost', (fatal: boolean, reason: string) => fatalEvents.push({ fatal, reason }))

    const onSignal = (s: LiveKitSession, msg: SignalResponse['message']) =>
      (s as unknown as { onSignal: (r: SignalResponse) => Promise<void> }).onSignal(new SignalResponse({ message: msg }))

    await onSignal(fatalSession, {
      case: 'leave',
      value: new LeaveRequest({ action: LeaveRequest_Action.DISCONNECT, canReconnect: false, reason: DisconnectReason.PARTICIPANT_REMOVED })
    })
    // Second leave does not emit a duplicate 'lost'
    await onSignal(fatalSession, {
      case: 'leave',
      value: new LeaveRequest({ action: LeaveRequest_Action.RECONNECT, canReconnect: true, reason: DisconnectReason.UNKNOWN_REASON })
    })
    assert.equal(fatalEvents.length, 1)
    assert.equal(fatalEvents[0].fatal, true)
    assert.match(fatalEvents[0].reason, /PARTICIPANT_REMOVED/)

    const retrySession = new LiveKitSession('wss://voice.fluxer.com', 'tok', logger)
    const retryEvents: Array<{ fatal: boolean; reason: string }> = []
    retrySession.on('lost', (fatal: boolean, reason: string) => retryEvents.push({ fatal, reason }))
    await onSignal(retrySession, {
      case: 'leave',
      value: new LeaveRequest({ action: LeaveRequest_Action.RECONNECT, canReconnect: true, reason: DisconnectReason.SIGNAL_CLOSE })
    })
    assert.equal(retryEvents.length, 1)
    assert.equal(retryEvents[0].fatal, false)
  })
})

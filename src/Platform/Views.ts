import type { ChannelRef, GuildKey } from './Scope'

export interface MemberView {
  scope: GuildKey
  userId: string
  username: string
  // Nickname, or the username when there is none
  displayName: string
  avatarUrl?: string
}

export interface ChannelView extends ChannelRef {
  name: string
}

// One of several connections a member can have at once (Fluxer), as the app shows it. previousId is set on a move
// where the app replaced the connection: the id it had in the channel it left.
export interface ConnectionView {
  id: string
  mobile: boolean
  previousId?: string
  // The member still has another connection in the channel it left / already had one in the channel it entered
  othersInLeft?: boolean
  othersInEntered?: boolean
}

// left only: leave, entered only: join, both: move. connection is set by platforms where a member
// can be connected more than once; each connection then has its own joins, leaves and moves.
export interface VoicePresenceChange {
  member: MemberView
  guildName: string
  left?: ChannelView
  entered?: ChannelView
  connection?: ConnectionView
}

// Screen share (Go Live) start or stop inside a voice channel
export interface VoiceStreamChange {
  member: MemberView
  guildName: string
  channel: ChannelView
  streaming: boolean
  connection?: ConnectionView
}

export interface MessageView {
  scope: GuildKey
  channelId: string
  authorId: string
  // Spoken before the message
  authorName: string
  fromSelf: boolean
  timestamp: number
  // Raw content; mention and emoji markup is replaced when the text is read out
  content: string
  hasPoll: boolean
  attachmentCount: number
  stickerNames: string[]
  forwarded: MessageView[]
  // name is undefined when the channel or role could not be found
  channelMentions: { id: string; name?: string }[]
  roleMentions: { id: string; name?: string }[]
  userMentions: { id: string; name: string }[]
  // Set when the message is a stream request
  streamRequest?: { name?: string }
}

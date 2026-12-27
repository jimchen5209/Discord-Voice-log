import { vsprintf } from 'sprintf-js'
import type { ILogObj, Logger } from 'tslog'
import type { MessageView } from '../Platform/Views'
import type { Lang } from '../Shared/Lang'

// Match paired <URL> before bare URLs so text after the closing bracket stays outside the link.
const url = /https?:\/\/(?:www\.)?([^/?#\s<>]+)(?:[/?#][^\s<>]*)?/
const token = new RegExp(String.raw`<a?:(\w+):\d+>|<(?:#|@[!&]?)\w+>|<${url.source}>|${url.source}`, 'g')

function parseMessageContent(logger: Logger<ILogObj>, message: MessageView, tts: Record<string, string>): string {
  if (!message.content) return ''

  const mentions = new Map<string, string>()
  for (const { id, name } of message.channelMentions) {
    mentions.set(`<#${id}>`, name === undefined ? tts.message_channel_mention_unknown : vsprintf(tts.message_channel_mention, [name]))
  }
  for (const { id, name } of message.roleMentions) {
    logger.debug(`Role ID: ${id}`)
    mentions.set(`<@&${id}>`, name === undefined ? tts.message_role_mention_unknown : vsprintf(tts.message_role_mention, [name]))
  }
  for (const { id, name } of message.userMentions) {
    mentions.set(`<@${id}>`, `@${name}`)
    mentions.set(`<@!${id}>`, `@${name}`)
  }

  // A single pass keeps tokens in replacement text literal.
  return message.content.replace(token, (match, emoji, wrappedDomain, bareDomain) => {
    if (emoji) return ` ${vsprintf(tts.message_emoji, [emoji])} `
    const domain = wrappedDomain ?? bareDomain
    if (domain) return ` ${vsprintf(tts.message_link, [domain])} `
    const mention = mentions.get(match)
    return mention === undefined ? match : ` ${mention} `
  })
}

export function parseMessage(logger: Logger<ILogObj>, message: MessageView, isContinuous: boolean, lang: string, i18n: Lang, isForward = false): string {
  if (message.fromSelf) {
    logger.debug('Skipped message from self')
    return ''
  }

  const tts = i18n.get(lang).display.voice_tts
  const text = parseMessageContent(logger, message, tts)
  let content = message.hasPoll ? tts.attachment_poll : ''

  if (message.attachmentCount > 0) {
    const template = message.attachmentCount === 1 ? tts.attachment_single : tts.attachment_multiple
    content = vsprintf(template, [message.attachmentCount])
  }

  if (message.stickerNames.length > 0) {
    const stickers = message.stickerNames.map((name) => vsprintf(tts.message_sticker, [name])).join(tts.multi_item_separator)
    if (!content) {
      content = stickers
    } else if (text) {
      content = [content, stickers].join(tts.multi_item_separator)
    } else {
      content = vsprintf(tts.multi_item_last_separator, [content, stickers])
    }
  }

  if (message.forwarded.length > 0) {
    const forwarded = message.forwarded.map((item) => parseMessage(logger, item, true, lang, i18n, true)).join(tts.multi_item_separator)
    const template = message.forwarded.length === 1 ? tts.forward_single : tts.forward_multiple
    content = vsprintf(template, [message.forwarded.length, forwarded])
  }

  if (content) {
    if (text) {
      content = vsprintf(tts.multi_item_last_separator, [content, vsprintf(tts.attachment_text, [text])])
    }
    if (!isForward) content = vsprintf(tts.attachment_message, [message.authorName, content])
  } else {
    content = text || tts.message_unknown
    if (!isContinuous && !isForward) content = vsprintf(tts.text_message, [message.authorName, content])
  }

  if (message.streamRequest) {
    content = vsprintf(tts.stream_request, [content.trim(), message.streamRequest.name])
  }

  return content.replace(/ +/g, ' ').trim()
}

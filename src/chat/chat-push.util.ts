import { ChatMessage, ChatMessageType } from '@prisma/client';

const MAX_LENGTH = 140;

/**
 * What a phone alert says about a chat message. It can show on a locked
 * screen, so a shared contact's numbers and a shared place are left out.
 */
export function chatPushBody(
  message: Pick<ChatMessage, 'type' | 'text' | 'originalFileName'>,
): string {
  switch (message.type) {
    case ChatMessageType.IMAGE:
      return 'Sent a photo';
    case ChatMessageType.VIDEO:
      return 'Sent a video';
    case ChatMessageType.VOICE_NOTE:
      return 'Sent a voice message';
    case ChatMessageType.FILE:
      return message.originalFileName
        ? `Sent a document: ${message.originalFileName}`
        : 'Sent a document';
    case ChatMessageType.LOCATION:
      return 'Shared a location';
    case ChatMessageType.CONTACT:
      return 'Shared a contact';
    default: {
      const text = Array.from(message.text?.trim() ?? '');
      if (!text.length) return 'New message';
      return text.length > MAX_LENGTH
        ? `${text.slice(0, MAX_LENGTH - 1).join('')}…`
        : text.join('');
    }
  }
}

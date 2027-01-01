import { ChatMessageType } from '@prisma/client';
import { chatPushBody } from './chat-push.util';

const body = (
  type: ChatMessageType,
  text: string | null = null,
  originalFileName: string | null = null,
) => chatPushBody({ type, text, originalFileName });

describe('chatPushBody', () => {
  it('shows text and shortens long messages', () => {
    expect(body(ChatMessageType.TEXT, ' On my way ')).toBe('On my way');
    const long = body(ChatMessageType.TEXT, '😀'.repeat(200));
    expect(Array.from(long)).toHaveLength(140);
    expect(long.endsWith('😀…')).toBe(true);
  });

  it('names attachments', () => {
    expect(body(ChatMessageType.IMAGE)).toBe('Sent a photo');
    expect(body(ChatMessageType.FILE, null, 'quote.pdf')).toBe(
      'Sent a document: quote.pdf',
    );
  });

  it('keeps phone numbers and addresses off the lock screen', () => {
    expect(body(ChatMessageType.CONTACT, 'Aline\n+250 788 000 000')).toBe(
      'Shared a contact',
    );
    expect(body(ChatMessageType.LOCATION, 'Home\nKG 1 Ave')).toBe(
      'Shared a location',
    );
  });
});

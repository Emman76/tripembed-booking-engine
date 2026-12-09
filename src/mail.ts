import type { SendMailOptions } from 'nodemailer';
import type { OutgoingMessage } from './engine.ts';

export function bookingEmail(message: OutgoingMessage, from: string, base: string): SendMailOptions {
  return {
    from, to: message.recipient, subject: message.subject, text: message.text,
    messageId: '<booking-' + message.id + '@' + new URL(base).hostname + '>',
    ...(message.attachment && { attachments: [{
      filename: message.attachment.filename,
      content: Buffer.from(message.attachment.content),
      contentType: 'application/pdf',
    }] }),
  };
}

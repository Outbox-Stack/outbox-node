import { Outbox, type WebhookEvent, type WhatsAppReply, type WhatsAppTemplateMessage, type WhatsAppTemplatePage } from '@getoutbox/sdk';

const outbox = new Outbox({ apiKey: 'key' });
const message: WhatsAppTemplateMessage = { to: '2348035550101', templateName: 'fee_reminder', language: 'en', optInConfirmed: true };
export const sent = outbox.whatsapp.sendTemplate(message, { idempotencyKey: 'invoice-8231-1' });

// @ts-expect-error the caller must confirm opt-in
export const noConsent: WhatsAppTemplateMessage = { ...message, optInConfirmed: false };
// @ts-expect-error opt-in is required
export const missingConsent: WhatsAppTemplateMessage = { to: '2348035550101', templateName: 'fee_reminder', language: 'en' };

export const replies: WhatsAppReply[] = [
  { to: '2348035550101', text: 'hi' },
  { to: '2348035550101', text: 'pick', header: 'Training', buttons: [{ id: 'am', title: 'Morning' }] },
  { to: '2348035550101', text: 'pick', footer: 'Reply any time', list: { buttonText: 'Sessions', sections: [{ rows: [{ id: 'am', title: 'Morning' }] }] } },
];
// @ts-expect-error buttons and list together
export const both: WhatsAppReply = { to: '2348035550101', text: 'pick', buttons: [{ id: 'am', title: 'Morning' }], list: { buttonText: 'Sessions', sections: [{ rows: [{ id: 'am', title: 'Morning' }] }] } };
// @ts-expect-error a header needs buttons or a list
export const headerOnly: WhatsAppReply = { to: '2348035550101', text: 'hi', header: 'Training' };

export function handle(event: WebhookEvent): string {
  switch (event.type) {
    case 'whatsapp.message.received':
      // @ts-expect-error connection fields are not on received messages
      void event.data.display_phone_number;
      return `${event.data.from} ${event.data.interactive_id ?? event.data.text} ${event.data.external_ref ?? ''}`;
    case 'whatsapp.connection.created':
      return event.data.display_phone_number + String(event.data.coexistence);
    case 'message.bounced':
      return event.data.to;
    case 'contact.subscribed':
      return event.data.email;
    default:
      // @ts-expect-error data is not narrowed to WhatsApp fields here
      return event.data.profile_name;
  }
}

export async function walk(): Promise<[string[], string | null, string]> {
  const names: string[] = [];
  for await (const t of outbox.whatsapp.iterateTemplates({ phoneNumberId: '1490469050811758' })) names.push(t.name);
  const page: WhatsAppTemplatePage = await outbox.whatsapp.listTemplatesPage({ after: 'c1' });
  const link = await outbox.whatsapp.createOnboardingLink({ externalRef: 'academy_42' });
  const connection = await outbox.whatsapp.getConnection();
  await outbox.whatsapp.disconnect(connection?.phoneNumberId ?? '1490469050811758');
  return [names, page.next, link.url];
}

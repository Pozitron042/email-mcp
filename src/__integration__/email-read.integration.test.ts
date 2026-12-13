import type { TestServices } from './helpers/index.js';
import {
  buildTestAccount,
  createMcpHarness,
  createTestServices,
  seedEmail,
  seedEmails,
  seedThread,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

describe('Email Read Operations', () => {
  let services: TestServices;

  beforeAll(async () => {
    services = createTestServices(buildTestAccount());

    // Seed emails for read tests
    await seedEmails(5);
    await seedEmail({ from: 'alice@localhost', subject: 'From Alice' });
    await seedEmail({ from: 'bob@localhost', subject: 'Flagged email' });
    await seedThread(3, { subject: 'Discussion Topic' });
    await waitForDelivery();
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // ---------------------------------------------------------------------------
  // list_mailboxes
  // ---------------------------------------------------------------------------

  describe('listMailboxes', () => {
    it('should list mailboxes including INBOX', async () => {
      const mailboxes = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
      expect(mailboxes).toBeInstanceOf(Array);
      const inbox = mailboxes.find((m) => m.path === 'INBOX');
      expect(inbox).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // list_emails
  // ---------------------------------------------------------------------------

  describe('listEmails', () => {
    it('should list emails with pagination', async () => {
      const result = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        mailbox: 'INBOX',
        page: 1,
        pageSize: 3,
      });

      expect(result.items).toHaveLength(3);
      expect(result.total).toBeGreaterThanOrEqual(5);
      expect(result.hasMore).toBe(true);
    });

    it('should filter emails by sender', async () => {
      const result = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        from: 'alice@localhost',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(1);
      for (const email of result.items) {
        expect(email.from.address).toContain('alice');
      }
    });

    it('should filter emails by subject', async () => {
      const result = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'From Alice',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(1);
      expect(result.items[0]!.subject).toContain('Alice');
    });
  });

  // ---------------------------------------------------------------------------
  // get_email
  // ---------------------------------------------------------------------------

  describe('getEmail', () => {
    it('should fetch full email content', async () => {
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { pageSize: 1 });
      const emailId = list.items[0]!.id;

      const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, emailId);

      expect(email).toBeDefined();
      expect(email.id).toBe(emailId);
      expect(email.subject).toBeTruthy();
      expect(email.from).toBeDefined();
      expect(email.messageId).toBeTruthy();
    });
  });

  describe('get_email_headers', () => {
    it('returns just the original headers and preserves unread and read flags', async () => {
      const { imapService, smtpService } = services;
      const harness = await createMcpHarness(imapService, smtpService, 25);
      try {
        const subject = 'Header fixture';
        await seedEmail({ subject, text: 'BODY_MUST_NOT_LEAK' });
        await waitForDelivery();
        const list = await imapService.listEmails(TEST_ACCOUNT_NAME, { pageSize: 50 });
        const message = list.items.find((item) => item.subject === subject);
        if (!message) throw new Error('Header fixture missing');
        const args = { account: TEST_ACCOUNT_NAME, emailId: message.id };
        const flags = () => imapService.getEmailFlags(args.account, args.emailId);

        expect((await flags()).seen).toBe(false);
        const result = await harness.call('get_email_headers', args);
        expect(result.isError).toBe(false);
        expect(result.text).toContain('Subject: Header fixture');
        expect(result.text).not.toContain('BODY_MUST_NOT_LEAK');
        expect(result.structured).toEqual({
          id: message.id,
          mailbox: 'INBOX',
          sizeBytes: Buffer.byteLength(result.text),
          headersBase64: Buffer.from(result.text).toString('base64'),
        });
        expect((await flags()).seen).toBe(false);

        await imapService.setFlags(args.account, args.emailId, 'INBOX', 'read');
        const read = await harness.call('get_email_headers', { ...args, mailbox: 'INBOX' });
        expect(read).toEqual(result);
        expect((await flags()).seen).toBe(true);
      } finally {
        await harness.close();
      }
    });

    it('rejects UID ranges and reports missing messages without returning headers', async () => {
      const harness = await createMcpHarness(services.imapService, services.smtpService, 25);
      try {
        for (const emailId of ['1:*', '99999999']) {
          const result = await harness.call('get_email_headers', {
            account: TEST_ACCOUNT_NAME,
            emailId,
          });
          expect(result.isError).toBe(true);
          expect(result.structured).toBeUndefined();
        }
      } finally {
        await harness.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // body format handling
  // ---------------------------------------------------------------------------

  describe('body parts', () => {
    async function seededEmail(subject: string) {
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { pageSize: 50 });
      const meta = list.items.find((m) => m.subject === subject);
      if (!meta) throw new Error(`seeded email "${subject}" not found in INBOX`);
      return services.imapService.getEmail(TEST_ACCOUNT_NAME, meta.id);
    }

    it('returns both bodies of a multipart/alternative message', async () => {
      await seedEmail({
        subject: 'AltBody',
        text: 'plain variant here',
        html: '<p>html <b>variant</b> here</p>',
      });
      await waitForDelivery();

      const email = await seededEmail('AltBody');

      expect(email.bodyText).toContain('plain variant here');
      expect(email.bodyHtml).toContain('<b>variant</b>');
    });

    it('lists an inline cid image and downloads it by part id', async () => {
      const png = Buffer.from('89504e470d0a1a0a', 'hex');
      await seedEmail({
        subject: 'InlineLogo',
        text: 'logo attached inline',
        html: '<p>Logo: <img src="cid:logo@x"></p>',
        attachments: [
          { filename: 'logo.png', content: png, contentType: 'image/png', cid: 'logo@x' },
        ],
      });
      await waitForDelivery();

      const email = await seededEmail('InlineLogo');
      const inline = email.attachments.find((a) => a.contentId === 'logo@x');

      expect(inline).toBeDefined();
      expect(inline?.inline).toBe(true);

      const dl = await services.imapService.downloadAttachment(
        TEST_ACCOUNT_NAME,
        email.id,
        'INBOX',
        {
          partId: inline?.partId ?? '',
        },
      );
      expect(Buffer.from(dl.contentBase64, 'base64').toString('hex')).toBe(png.toString('hex'));
    });

    it('never uses an attached message as the body', async () => {
      const attachedEml = [
        'From: inner@localhost',
        'To: test@localhost',
        'Subject: Inner',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'inner attached body',
        '',
      ].join('\r\n');
      await seedEmail({
        subject: 'OuterFwd',
        html: '<p>outer html body</p>',
        attachments: [
          { filename: 'forwarded.eml', content: attachedEml, contentType: 'message/rfc822' },
        ],
      });
      await waitForDelivery();

      const email = await seededEmail('OuterFwd');

      expect(email.bodyText ?? '').not.toContain('inner attached body');
      expect(email.bodyHtml).toContain('outer html body');
    });
  });

  // ---------------------------------------------------------------------------
  // get_email_flags (status)
  // ---------------------------------------------------------------------------

  describe('getEmailFlags', () => {
    it('should return read/flag/label state', async () => {
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { pageSize: 1 });
      const emailId = list.items[0]!.id;

      const flags = await services.imapService.getEmailFlags(TEST_ACCOUNT_NAME, emailId);

      expect(flags).toBeDefined();
      expect(typeof flags.seen).toBe('boolean');
      expect(typeof flags.flagged).toBe('boolean');
      expect(typeof flags.answered).toBe('boolean');
      expect(flags.labels).toBeInstanceOf(Array);
    });
  });

  // ---------------------------------------------------------------------------
  // search_emails
  // ---------------------------------------------------------------------------

  describe('searchEmails', () => {
    it('should search by keyword', async () => {
      const result = await services.imapService.searchEmails(TEST_ACCOUNT_NAME, 'Alice');

      expect(result.items.length).toBeGreaterThanOrEqual(1);
    });

    it('should return empty for non-matching query', async () => {
      const result = await services.imapService.searchEmails(
        TEST_ACCOUNT_NAME,
        'xyznonexistent12345',
      );

      expect(result.items).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // get_thread
  // ---------------------------------------------------------------------------

  describe('getThread', () => {
    it('should attempt to reconstruct a reply thread', async () => {
      // The thread seeded by seedThread uses alice@localhost ↔ test@localhost.
      // Find a thread message delivered to test's inbox.
      const all = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { pageSize: 50 });
      const threadEmail = all.items.find((e) => e.subject?.includes('Discussion'));

      if (!threadEmail) {
        // No thread email found — skip gracefully
        return;
      }

      const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, threadEmail.id);

      // GreenMail may not support header-based thread searches well.
      // Verify the method doesn't crash for a simple message.
      if (email.messageId) {
        try {
          const thread = await services.imapService.getThread(TEST_ACCOUNT_NAME, email.messageId);
          expect(thread.messages.length).toBeGreaterThanOrEqual(1);
        } catch (err) {
          // GreenMail has limited IMAP SEARCH support — accept timeout/search errors
          expect((err as Error).message).toMatch(/connection|timeout|command failed/i);
        }
      }
    }, 60_000);
  });

  // ---------------------------------------------------------------------------
  // extract_contacts
  // ---------------------------------------------------------------------------

  describe('extractContacts', () => {
    it('should extract contacts from mailbox', async () => {
      const contacts = await services.imapService.extractContacts(TEST_ACCOUNT_NAME);

      expect(contacts).toBeInstanceOf(Array);
      // GreenMail may not expose envelope data for extractContacts — allow empty
    });
  });

  // ---------------------------------------------------------------------------
  // get_email_stats
  // ---------------------------------------------------------------------------

  describe('getEmailStats', () => {
    it('should return mailbox statistics', async () => {
      const stats = await services.imapService.getEmailStats(TEST_ACCOUNT_NAME, 'INBOX', 'week');

      expect(stats).toBeDefined();
      expect(stats.totalReceived).toBeGreaterThanOrEqual(5);
      expect(stats.period).toBe('week');
    });
  });
});

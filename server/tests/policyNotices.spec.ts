import { after, afterEach, beforeEach, describe, it } from 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import { server } from '..';
import { PolicyDocumentVersion, PolicyNotification, User } from '../models';
import { PolicyNoticeTemplate } from '../models/PolicyNoticeTemplate';
import { PolicyValidationError } from '../services/policies';
import { releaseKeyFor, renderReleaseNotice, sendReleaseNotice } from '../services/policyNotices';
import { publishTestVersion } from './test-helpers';

const BEFORE_EFFECTIVE = new Date('2026-12-01T00:00:00Z');

async function expectRejection(promise: Promise<unknown>) {
  let err: unknown;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  expect(err).to.be.instanceOf(PolicyValidationError);
}

describe('policy change notices', () => {
  let ids: number[];

  beforeEach(async () => {
    const tos = await publishTestVersion('terms_of_service', '2026-11-30', new Date('2026-11-30T00:00:00Z'), new Date('2026-12-30T00:00:00Z'), true);
    const pp = await publishTestVersion('privacy_policy', '2026-11-30', new Date('2026-11-30T00:00:00Z'), new Date('2026-12-30T00:00:00Z'), true);
    ids = [tos.id, pp.id];
  });
  afterEach(async () => {
    await PolicyNotification.destroy({ where: {} });
    await PolicyNoticeTemplate.destroy({ where: {} });
    await PolicyDocumentVersion.destroy({ where: {} });
    await User.destroy({ where: {} });
  });
  after(async () => {
    if (server?.listening) server.close();
  });

  const fakeMailer = () => ({
    sendWithResult: sinon.stub().callsFake(async ({ destination }) => (
      destination.to[0].startsWith('suppressed')
        ? { ok: false, messageId: null, suppressed: true }
        : { ok: true, messageId: `msg-${destination.to[0]}`, suppressed: false }
    )),
  });

  async function users(...emails: string[]) {
    return Promise.all(emails.map((email) => User.create({ uuid: uuidv4(), email, disabled: false, expired: false })));
  }

  it('emails each active user once, with message ids, and logs suppressed addresses', async () => {
    await users('a@example.com', 'b@example.com', 'suppressed@example.com');
    await User.create({ uuid: uuidv4(), email: 'disabled@example.com', disabled: true, expired: false });
    const mailer = fakeMailer();

    const result = await sendReleaseNotice({ versionIds: ids, mailer, batchSize: 2, delayMs: 0, now: BEFORE_EFFECTIVE });

    expect(result.sent).to.equal(2);
    expect(result.suppressed).to.equal(1);
    expect(mailer.sendWithResult.callCount).to.equal(3);
    expect(mailer.sendWithResult.firstCall.args[0].kind).to.equal('transactional');
    const rows = await PolicyNotification.findAll({ where: { release_key: releaseKeyFor(ids) } });
    expect(rows).to.have.length(3);
    expect(rows.filter((r) => r.status === 'sent').every((r) => r.provider_message_id?.startsWith('msg-'))).to.equal(true);
    expect(await PolicyNoticeTemplate.count()).to.equal(1);
  });

  it('skips users already notified when resumed', async () => {
    const [a] = await users('a@example.com', 'b@example.com', 'c@example.com');
    await PolicyNotification.create({
      user_id: a.uuid,
      release_key: releaseKeyFor(ids),
      document_version_ids: ids,
      channel: 'email',
      template_version: 'x'.repeat(64),
      sent_at: new Date(),
      provider_message_id: 'earlier',
      status: 'sent',
    });
    const mailer = fakeMailer();

    const result = await sendReleaseNotice({ versionIds: [...ids].reverse(), mailer, batchSize: 1, delayMs: 0, now: BEFORE_EFFECTIVE });

    expect(result.skipped).to.equal(1);
    expect(result.sent).to.equal(2);
    expect(mailer.sendWithResult.getCalls().map((c) => c.args[0].destination.to[0])).to.not.include('a@example.com');
    expect(await PolicyNotification.count({ where: { user_id: a.uuid } })).to.equal(1);
  });

  it('retries users whose earlier send failed', async () => {
    const [a] = await users('a@example.com');
    const failing = { sendWithResult: sinon.stub().rejects(new Error('SES down')) };
    const first = await sendReleaseNotice({ versionIds: ids, mailer: failing, delayMs: 0, now: BEFORE_EFFECTIVE });
    expect(first.failed).to.equal(1);

    const second = await sendReleaseNotice({ versionIds: ids, mailer: fakeMailer(), delayMs: 0, now: BEFORE_EFFECTIVE });
    expect(second.sent).to.equal(1);
    const statuses = (await PolicyNotification.findAll({ where: { user_id: a.uuid } })).map((r) => r.status).sort();
    expect(statuses).to.deep.equal(['failed', 'sent']);
  });

  it('refuses to send once the release is in effect', async () => {
    await users('a@example.com');
    const mailer = fakeMailer();
    await expectRejection(sendReleaseNotice({ versionIds: ids, mailer, now: new Date('2026-12-30T00:00:00Z') }));
    expect(mailer.sendWithResult.called).to.equal(false);
    expect(await PolicyNotification.count()).to.equal(0);
  });

  it('renders one notice naming both documents, the effective date and links', async () => {
    const versions = await PolicyDocumentVersion.findAll({ where: { id: ids }, order: [['document_type', 'ASC']] });
    const { subject, htmlContent, templateVersion } = await renderReleaseNotice(versions);
    expect(subject).to.equal('Updates to the LibreTexts Privacy Policy and Terms of Service');
    expect(htmlContent).to.include('December 30, 2026');
    expect(htmlContent).to.include('https://libretexts.org/privacy_policy/2026-11-30');
    expect(htmlContent).to.include('https://libretexts.org/terms_of_service/2026-11-30');
    expect(htmlContent).to.include('Test change');
    expect((await PolicyNoticeTemplate.findByPk(templateVersion))?.html).to.equal(htmlContent);
  });

  it('sends nothing for a non-material release', async () => {
    await users('a@example.com');
    const typo = await publishTestVersion('privacy_policy', 'typo-fix', new Date('2026-11-30T00:00:00Z'), new Date('2027-01-15T00:00:00Z'), false);
    const mailer = fakeMailer();
    await expectRejection(sendReleaseNotice({ versionIds: [typo.id], mailer, now: BEFORE_EFFECTIVE }));
    expect(mailer.sendWithResult.called).to.equal(false);
  });
});

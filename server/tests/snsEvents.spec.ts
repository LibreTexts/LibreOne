import { after, afterEach, before, describe, it } from 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import MessageValidator from 'sns-validator';
import { server } from '..';
import { EmailEvent, MarketingConsentEvent, PolicyNotification, User } from '../models';

const WEBHOOK_PATH = '/api/v1/sns/ses-events';
const ALLOWED_TOPIC = 'arn:aws:sns:us-east-1:000000000000:dev-libreone-ses';

function bouncePayload(opts: {
  email: string;
  messageId?: string;
  bounceType?: 'Permanent' | 'Transient';
}) {
  return {
    notificationType: 'Bounce' as const,
    mail: {
      messageId: opts.messageId ?? `msg-${uuidv4()}`,
      timestamp: new Date().toISOString(),
    },
    bounce: {
      bounceType: opts.bounceType ?? 'Permanent',
      bounceSubType: 'General',
      feedbackId: `fb-${uuidv4()}`,
      timestamp: new Date().toISOString(),
      bouncedRecipients: [{
        emailAddress: opts.email,
        diagnosticCode: '550 5.1.1 user unknown',
      }],
    },
  };
}

function complaintPayload(opts: { email: string; messageId?: string }) {
  return {
    notificationType: 'Complaint' as const,
    mail: {
      messageId: opts.messageId ?? `msg-${uuidv4()}`,
      timestamp: new Date().toISOString(),
    },
    complaint: {
      feedbackId: `fb-${uuidv4()}`,
      complaintFeedbackType: 'abuse',
      timestamp: new Date().toISOString(),
      complainedRecipients: [{ emailAddress: opts.email }],
    },
  };
}

function deliveryPayload(opts: { email: string; messageId: string }) {
  return {
    notificationType: 'Delivery' as const,
    mail: { messageId: opts.messageId, timestamp: new Date().toISOString() },
    delivery: { timestamp: new Date().toISOString(), recipients: [opts.email] },
  };
}

async function policyNotice(userId: string, messageId: string) {
  return PolicyNotification.create({
    user_id: userId,
    release_key: '1,2',
    document_version_ids: [1, 2],
    channel: 'email',
    template_version: 'x'.repeat(64),
    sent_at: new Date(),
    provider_message_id: messageId,
    status: 'sent',
  });
}

function envelope(opts: {
  type?: 'Notification' | 'SubscriptionConfirmation';
  topicArn?: string;
  message?: object;
  subscribeUrl?: string;
}) {
  return {
    Type: opts.type ?? 'Notification',
    TopicArn: opts.topicArn ?? ALLOWED_TOPIC,
    MessageId: uuidv4(),
    Message: opts.message ? JSON.stringify(opts.message) : '',
    SubscribeURL: opts.subscribeUrl,
  };
}

describe('SNS Event Webhook', () => {
  let validateStub: sinon.SinonStub;
  let originalFetch: typeof globalThis.fetch;

  before(() => {
    process.env.SES_SNS_TOPIC_ARNS = ALLOWED_TOPIC;
    validateStub = sinon.stub(MessageValidator.prototype, 'validate');
    validateStub.callsFake((_msg, cb) => cb(null, _msg));
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    validateStub.resetHistory();
    validateStub.callsFake((_msg, cb) => cb(null, _msg));
    globalThis.fetch = originalFetch;
    await PolicyNotification.destroy({ where: {} });
    await MarketingConsentEvent.destroy({ where: {} });
    await EmailEvent.destroy({ where: {} });
    await User.destroy({ where: {} });
  });

  after(async () => {
    validateStub.restore();
    if (server?.listening) server.close();
  });

  const post = (message: object) => request(server)
    .post(WEBHOOK_PATH)
    .set('Content-Type', 'application/json')
    .send(envelope({ message }));

  it('marks a policy notice delivered without touching marketing consent', async () => {
    const user = await User.create({ uuid: uuidv4(), email: 'notice@example.com', mktg_email_opt_in: true });
    const row = await policyNotice(user.uuid, 'msg-delivered');
    const res = await post(deliveryPayload({ email: 'notice@example.com', messageId: 'msg-delivered' }));
    expect(res.status).to.equal(200);
    await row.reload();
    expect(row.status).to.equal('delivered');
    expect(row.status_updated_at).to.be.instanceOf(Date);
    expect(await EmailEvent.count()).to.equal(0);
    expect(await MarketingConsentEvent.count()).to.equal(0);
  });

  it('marks a policy notice bounced', async () => {
    const user = await User.create({ uuid: uuidv4(), email: 'notice-bounce@example.com' });
    const row = await policyNotice(user.uuid, 'msg-bounced');
    await post(bouncePayload({ email: 'notice-bounce@example.com', messageId: 'msg-bounced' }));
    await row.reload();
    expect(row.status).to.equal('bounced');
  });

  it('does not downgrade a delivered notice on a later transient bounce', async () => {
    const user = await User.create({ uuid: uuidv4(), email: 'notice-late@example.com' });
    const row = await policyNotice(user.uuid, 'msg-late');
    await post(deliveryPayload({ email: 'notice-late@example.com', messageId: 'msg-late' }));
    await post(bouncePayload({ email: 'notice-late@example.com', messageId: 'msg-late', bounceType: 'Transient' }));
    await row.reload();
    expect(row.status).to.equal('delivered');
  });

  it('rejects messages whose signature fails validation', async () => {
    validateStub.callsFake((_msg, cb) => cb(new Error('bad signature')));
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({ message: bouncePayload({ email: 'x@example.com' }) }));
    expect(res.status).to.equal(401);
    expect(await EmailEvent.count()).to.equal(0);
  });

  it('rejects notifications from disallowed TopicArns', async () => {
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({
        topicArn: 'arn:aws:sns:us-east-1:999999999999:attacker',
        message: bouncePayload({ email: 'x@example.com' }),
      }));
    expect(res.status).to.equal(403);
    expect(await EmailEvent.count()).to.equal(0);
  });

  it('auto-confirms SubscriptionConfirmation messages by GETing SubscribeURL', async () => {
    const fetchStub = sinon.stub().resolves({ ok: true } as Response);
    globalThis.fetch = fetchStub as unknown as typeof globalThis.fetch;
    const subscribeUrl = 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc';
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({ type: 'SubscriptionConfirmation', subscribeUrl }));
    expect(res.status).to.equal(200);
    expect(res.body.confirmed).to.equal(true);
    expect(fetchStub.calledOnceWith(subscribeUrl)).to.equal(true);
    expect(await EmailEvent.count()).to.equal(0);
  });

  it('records a hard bounce and suppresses the user', async () => {
    const user = await User.create({
      uuid: uuidv4(),
      email: 'bouncer@example.com',
      mktg_email_opt_in: true,
    });
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({ message: bouncePayload({ email: 'bouncer@example.com' }) }));
    expect(res.status).to.equal(200);
    expect(res.body.processed).to.equal(1);

    const events = await EmailEvent.findAll();
    expect(events).to.have.length(1);
    expect(events[0].event_type).to.equal('HARD_BOUNCE');
    expect(events[0].user_uuid).to.equal(user.uuid);

    const reloaded = await User.findOne({ where: { uuid: user.uuid } });
    expect(reloaded?.email_deliverability_status).to.equal('SUPPRESSED');
    expect(reloaded?.mktg_email_opt_in).to.equal(false);

    const ledger = await MarketingConsentEvent.findAll({ where: { user_uuid: user.uuid } });
    expect(ledger).to.have.length(1);
    expect(ledger[0].reason).to.equal('HARD_BOUNCE');
    expect(ledger[0].source).to.equal('SES_EVENT');
    expect(ledger[0].email_event_id).to.equal(events[0].id);
  });

  it('attaches a bounce to the user when SES reports a different casing', async () => {
    const user = await User.create({
      uuid: uuidv4(),
      email: 'bouncer@example.com',
      mktg_email_opt_in: true,
    });
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({ message: bouncePayload({ email: 'Bouncer@Example.COM' }) }));
    expect(res.status).to.equal(200);
    expect(res.body.processed).to.equal(1);

    const events = await EmailEvent.findAll();
    expect(events).to.have.length(1);
    expect(events[0].email).to.equal('bouncer@example.com');
    expect(events[0].user_uuid).to.equal(user.uuid);

    const reloaded = await User.findOne({ where: { uuid: user.uuid } });
    expect(reloaded?.email_deliverability_status).to.equal('SUPPRESSED');
  });

  it('records a complaint and suppresses the user', async () => {
    const user = await User.create({
      uuid: uuidv4(),
      email: 'complainer@example.com',
      mktg_email_opt_in: true,
    });
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({ message: complaintPayload({ email: 'complainer@example.com' }) }));
    expect(res.status).to.equal(200);

    const reloaded = await User.findOne({ where: { uuid: user.uuid } });
    expect(reloaded?.email_deliverability_status).to.equal('SUPPRESSED');
    expect(reloaded?.mktg_suppression_reason).to.equal('COMPLAINT');
  });

  it('records a soft bounce without suppressing the user', async () => {
    const user = await User.create({
      uuid: uuidv4(),
      email: 'soft@example.com',
      mktg_email_opt_in: true,
    });
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({
        message: bouncePayload({ email: 'soft@example.com', bounceType: 'Transient' }),
      }));
    expect(res.status).to.equal(200);

    expect(await EmailEvent.count()).to.equal(1);
    const reloaded = await User.findOne({ where: { uuid: user.uuid } });
    expect(reloaded?.mktg_email_opt_in).to.equal(true);
    expect(reloaded?.email_deliverability_status).to.equal('DELIVERABLE');
    expect(await MarketingConsentEvent.count()).to.equal(0);
  });

  it('is idempotent on duplicate SES messageId redelivery', async () => {
    const user = await User.create({
      uuid: uuidv4(),
      email: 'dupe@example.com',
      mktg_email_opt_in: true,
    });
    const payload = bouncePayload({ email: 'dupe@example.com', messageId: 'fixed-msg-1' });
    const send = () => request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({ message: payload }));

    await send();
    const second = await send();
    expect(second.status).to.equal(200);

    expect(await EmailEvent.count()).to.equal(1);
    expect(await MarketingConsentEvent.count({ where: { user_uuid: user.uuid } })).to.equal(1);
  });

  it('stores events for unknown emails without a ledger row', async () => {
    const res = await request(server)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .send(envelope({ message: bouncePayload({ email: 'ghost@example.com' }) }));
    expect(res.status).to.equal(200);

    const events = await EmailEvent.findAll();
    expect(events).to.have.length(1);
    expect(events[0].user_uuid).to.equal(null);
    expect(await MarketingConsentEvent.count()).to.equal(0);
  });
});

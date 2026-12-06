import { after, afterEach, describe, it } from 'mocha';
import { expect } from 'chai';
import { v4 as uuidv4 } from 'uuid';
import { server } from '..';
import { User } from '../models';
import { MailController } from '../controllers/MailController';

describe('MailController', () => {
  afterEach(async () => {
    await User.destroy({ where: {} });
  });
  after(async () => {
    if (server?.listening) server.close();
  });

  const message = (to: string) => ({ destination: { to: [to] }, subject: 'Hi', htmlContent: '<p>Hi</p>' });

  it('reports a suppressed recipient', async () => {
    await User.create({ uuid: uuidv4(), email: 'bounced@example.com', email_deliverability_status: 'SUPPRESSED' });
    const result = await new MailController().sendWithResult(message('bounced@example.com'));
    expect(result).to.deep.equal({ ok: false, messageId: null, suppressed: true });
  });

  it('simulates a send outside production with no message id', async () => {
    const result = await new MailController().sendWithResult(message('someone@example.com'));
    expect(result).to.deep.equal({ ok: true, messageId: null, suppressed: false });
  });

  it('keeps send() as a boolean', async () => {
    expect(await new MailController().send(message('someone@example.com'))).to.equal(true);
  });
});

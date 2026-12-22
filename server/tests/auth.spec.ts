import _ from 'lodash';
import { after, describe, it } from 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import Joi from 'joi';
import { randomBytes } from 'crypto';
import { Op } from 'sequelize';
import bcrypt from 'bcryptjs';
import { server } from '..';
import {
  Application,
  EmailVerification, MarketingConsentEvent, Organization,
  PolicyAcceptance,
  PolicyDocumentVersion,
  ResetPasswordToken, sequelize,
  User,
  UserApplication, UserOrganization,
} from '../models';
import { EmailVerificationController } from '../controllers/EmailVerificationController';
import { MailController } from '../controllers/MailController';
import { consentTextVersion } from '../services/policies';
import {
  createSessionCookiesForTest,
  destroyTestSessions,
  seedLegacyAnd2026Policies,
  testAppData,
} from './test-helpers';

const registerAndGetPendingCookie = async (email: string): Promise<string> => {
  const response = await request(server)
    .post('/api/v1/auth/register')
    .send({ email, password: 'ThisIsASuperStrongPassword!', ...CONSENT });
  const cookies: string[] = response.get('Set-Cookie') ?? [];
  const pending = cookies.find((c) => c.startsWith('one_pending_registration='));
  expect(pending).to.exist;
  return pending!.split(';')[0];
};

/** Moves the latest code for an address past the resend cooldown. */
const expireResendCooldown = async (email: string): Promise<void> => {
  await sequelize.query('UPDATE email_verifications SET created_at = ? WHERE email = ?', {
    replacements: [new Date(Date.now() - 120_000), email],
  });
};

const codeFor = async (email: string): Promise<number> => {
  const verification = await EmailVerification.findOne({ where: { email } });
  expect(verification).to.exist;
  return verification!.code;
};

const CONSENT = { accept_terms: true, acknowledge_privacy: true };

describe('Authentication and Authorization', async () => {
  let defaultApp1: Application;
  let defaultApp2: Application;

  before(async () => {
    [defaultApp1, defaultApp2] = await Application.bulkCreate([
      testAppData(),
      testAppData({ name: 'AppTwo' }),
    ]);
  });

  afterEach(async () => {
    await destroyTestSessions();
    await MarketingConsentEvent.destroy({ where: {} });
    await UserOrganization.destroy({ where: {} });
    await EmailVerification.destroy({ where: {} });
    await User.destroy({ where: {} });
    await Organization.destroy({ where: { name: 'Option B College' } });
  });

  after(async () => {
    await destroyTestSessions();
    await Application.destroy({ where: {} });
    await MarketingConsentEvent.destroy({ where: {} });
    await EmailVerification.destroy({ where: {} });
    await UserOrganization.destroy({ where: {} });
    await User.destroy({ where: {} });
    if (server?.listening) {
      server.close();
    }
  });

  describe('Registration', () => {
    let policies: Awaited<ReturnType<typeof seedLegacyAnd2026Policies>>;
    before(async () => {
      policies = await seedLegacyAnd2026Policies();
    });
    afterEach(async () => {
      sinon.restore();
      await PolicyAcceptance.destroy({ where: {} });
    });
    after(async () => {
      await PolicyDocumentVersion.destroy({ where: {} });
    });

    it('should register user', async () => {
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: 'info@libretexts.org', password: 'ThisIsASuperStrongPassword!', ...CONSENT });
      
      expect(response.status).to.equal(201);
      const uuid = response.body?.data?.uuid;
      expect(uuid).to.exist;
      expect(Joi.string().guid({ version: 'uuidv4' }).validate(uuid).error).to.not.exist;

      const user1 = await User.unscoped().findOne({ where: { uuid } });
      const emailVerify1 = await EmailVerification.findOne({
        where: {
          [Op.and]: [
            { user_id: uuid },
            { email: 'info@libretexts.org' },
          ],
        },
      });
      expect(user1).to.exist;
      expect(_.pick(user1?.get(), ['uuid', 'email', 'first_name', 'last_name'])).to.deep.equal({
        uuid,
        email: 'info@libretexts.org',
        first_name: 'LibreTexts',
        last_name: 'User',
      });
      expect(emailVerify1).to.exist;
      expect(emailVerify1?.get('code')).to.be.greaterThan(99999);
      await emailVerify1?.destroy();
      await user1?.destroy();
    });
    it('should report whether an email is available', async () => {
      const open = await request(server)
        .post('/api/v1/auth/check-email')
        .send({ email: 'new-person@libretexts.org' });
      expect(open.status).to.equal(200);
      expect(open.body?.data?.available).to.equal(true);

      await User.create({
        uuid: uuidv4(),
        email: 'new-person@libretexts.org',
      });
      const taken = await request(server)
        .post('/api/v1/auth/check-email')
        .send({ email: 'new-person@libretexts.org' });
      expect(taken.status).to.equal(200);
      expect(taken.body?.data?.available).to.equal(false);
    });
    it('should register a user with the full profile', async () => {
      const org = await Organization.create({ name: 'Option B College' });
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({
          email: 'jordan@libretexts.org',
          password: 'ThisIsASuperStrongPassword!',
          first_name: 'Jordan',
          last_name: 'Turner',
          user_type: 'instructor',
          lang: 'en-US',
          time_zone: 'America/Los_Angeles',
          mktg_email_opt_in: true,
          organization_id: org.id,
          ...CONSENT,
        });

      expect(response.status).to.equal(201);
      const uuid = response.body?.data?.uuid;
      const user = await User.findOne({ where: { uuid } });
      expect(user?.get('first_name')).to.equal('Jordan');
      expect(user?.get('last_name')).to.equal('Turner');
      expect(user?.get('user_type')).to.equal('instructor');
      expect(user?.get('lang')).to.equal('en-US');
      expect(user?.get('time_zone')).to.equal('America/Los_Angeles');
      expect(user?.get('mktg_email_opt_in')).to.equal(true);
      expect(user?.get('disabled')).to.equal(true);
      const membership = await UserOrganization.findOne({ where: { user_id: uuid, organization_id: org.id } });
      expect(membership).to.exist;
    });
    it('should rate limit verification resends', async () => {
      const cookie = await registerAndGetPendingCookie('info@libretexts.org');

      const response = await request(server)
        .post('/api/v1/auth/resend-verification')
        .set('Cookie', cookie);

      expect(response.status).to.equal(429);
      expect(response.get('Retry-After')).to.exist;
    });
    it('should refuse resends without the pending registration cookie', async () => {
      await registerAndGetPendingCookie('info@libretexts.org');

      const resend = await request(server).post('/api/v1/auth/resend-verification');
      expect(resend.status).to.equal(401);
    });
    it('should report a pending registration address as available', async () => {
      await registerAndGetPendingCookie('info@libretexts.org');

      const response = await request(server)
        .post('/api/v1/auth/check-email')
        .send({ email: 'info@libretexts.org' });
      expect(response.body?.data?.available).to.equal(true);
    });
    it('should let anyone register over a pending registration and retire the old cookie', async () => {
      const oldCookie = await registerAndGetPendingCookie('info@libretexts.org');
      const original = await User.findOne({ where: { email: 'info@libretexts.org' } });
      await expireResendCooldown('info@libretexts.org');

      const newCookie = await registerAndGetPendingCookie('info@libretexts.org');
      const replaced = await User.findOne({ where: { email: 'info@libretexts.org' } });
      expect(replaced?.uuid).to.equal(original?.uuid);

      const stale = await request(server)
        .get('/api/v1/auth/pending-registration')
        .set('Cookie', oldCookie);
      expect(stale.status).to.equal(404);
      const fresh = await request(server)
        .get('/api/v1/auth/pending-registration')
        .set('Cookie', newCookie);
      expect(fresh.status).to.equal(200);
    });
    it('should refuse to register over a pending registration inside the resend cooldown', async () => {
      await registerAndGetPendingCookie('info@libretexts.org');
      const firstCode = await codeFor('info@libretexts.org');

      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: 'info@libretexts.org', password: 'ADifferentStrongPassword!9', ...CONSENT });
      expect(response.status).to.equal(429);
      expect(await codeFor('info@libretexts.org')).to.equal(firstCode);
    });
    it('should refuse to register over a verified account', async () => {
      const cookie = await registerAndGetPendingCookie('info@libretexts.org');
      const verified = await request(server)
        .post('/api/v1/auth/verify-email')
        .set('Cookie', cookie)
        .send({ email: 'info@libretexts.org', code: await codeFor('info@libretexts.org') });
      expect(verified.status).to.equal(200);

      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: 'info@libretexts.org', password: 'ADifferentStrongPassword!9', ...CONSENT });
      expect(response.status).to.equal(409);
    });
    it('should not let anyone register over an admin-disabled account', async () => {
      await registerAndGetPendingCookie('info@libretexts.org');
      await User.update(
        { disabled_reason: 'spam', disabled_date: new Date() },
        { where: { email: 'info@libretexts.org' } },
      );
      await expireResendCooldown('info@libretexts.org');

      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: 'info@libretexts.org', password: 'ADifferentStrongPassword!9', ...CONSENT });
      expect(response.status).to.equal(409);
    });
    it('should not let an earlier browser redeem a code from a later registration', async () => {
      const victimCookie = await registerAndGetPendingCookie('info@libretexts.org');
      await expireResendCooldown('info@libretexts.org');
      await registerAndGetPendingCookie('info@libretexts.org');
      const code = await codeFor('info@libretexts.org');

      const response = await request(server)
        .post('/api/v1/auth/verify-email')
        .set('Cookie', victimCookie)
        .send({ email: 'info@libretexts.org', code });
      expect(response.status).to.equal(401);
      expect(response.get('Set-Cookie')).to.not.exist;
      // Rejected before the code is checked, so the inbox owner can still use it.
      expect(await codeFor('info@libretexts.org')).to.equal(code);
    });
    it('should refuse to verify without the pending registration cookie', async () => {
      await registerAndGetPendingCookie('info@libretexts.org');

      const response = await request(server)
        .post('/api/v1/auth/verify-email')
        .send({ email: 'info@libretexts.org', code: await codeFor('info@libretexts.org') });
      expect(response.status).to.equal(401);
    });
    it('should reject a code sent to an address the account no longer uses', async () => {
      const cookie = await registerAndGetPendingCookie('info@libretexts.org');
      const user1 = await User.findOne({ where: { email: 'info@libretexts.org' } });
      const verifyCode = await new EmailVerificationController().createVerification(
        user1!.uuid,
        'old@libretexts.org',
      );

      const response = await request(server)
        .post('/api/v1/auth/verify-email')
        .set('Cookie', cookie)
        .send({ email: 'old@libretexts.org', code: verifyCode });
      expect(response.status).to.equal(400);
    });
    it('should report the pending registration for this browser only', async () => {
      const cookie = await registerAndGetPendingCookie('info@libretexts.org');

      const withCookie = await request(server)
        .get('/api/v1/auth/pending-registration')
        .set('Cookie', cookie);
      expect(withCookie.status).to.equal(200);
      expect(withCookie.body?.data?.email).to.equal('info@libretexts.org');

      const withoutCookie = await request(server).get('/api/v1/auth/pending-registration');
      expect(withoutCookie.status).to.equal(404);
    });
    it('should register and verify a mixed-case address in canonical form', async () => {
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: '  Info.User@LibreTexts.ORG ', password: 'ThisIsASuperStrongPassword!', ...CONSENT });

      expect(response.status).to.equal(201);
      const cookie = (response.get('Set-Cookie') ?? [])
        .find((c: string) => c.startsWith('one_pending_registration='))!
        .split(';')[0];
      const uuid = response.body?.data?.uuid;
      expect(uuid).to.exist;

      const user1 = await User.unscoped().findOne({ where: { uuid } });
      expect(user1?.get('email')).to.equal('info.user@libretexts.org');

      const emailVerify1 = await EmailVerification.findOne({ where: { user_id: uuid } });
      expect(emailVerify1?.get('email')).to.equal('info.user@libretexts.org');

      // The address the user types on the verification screen need not match the casing
      // they typed on the registration screen.
      const verifyResponse = await request(server)
        .post('/api/v1/auth/verify-email')
        .set('Cookie', cookie)
        .send({ email: 'INFO.USER@libretexts.org', code: emailVerify1?.get('code') });

      expect(verifyResponse.status).to.equal(200);
      expect(verifyResponse.body?.data).to.deep.equal({ uuid });
      // No manual cleanup: verify-email opens a session that references the user, and
      // afterEach removes sessions before users.
    });
    it('should error on existing user differing only by case', async () => {
      await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: 'Info@LibreTexts.ORG', password: 'ThisIsASuperStrongPassword!', ...CONSENT });

      expect(response.status).to.equal(409);
    });
    it('should record exactly one acceptance per document type at registration', async () => {
      const response = await request(server)
        .post('/api/v1/auth/register')
        .set('User-Agent', 'registration-test')
        .send({ email: 'consent@libretexts.org', password: 'ThisIsASuperStrongPassword!', ...CONSENT, locale: 'es-mx' });
      expect(response.status).to.equal(201);
      const uuid = response.body.data.uuid;

      const rows = await PolicyAcceptance.findAll({ where: { user_id: uuid } });
      expect(rows.map((r) => r.document_type).sort()).to.deep.equal(['privacy_policy', 'terms_of_service']);
      const now = Date.now();
      const bound = now >= policies.tos.published_at.getTime()
        ? [policies.tos.id, policies.pp.id]
        : [policies.legacyTos.id, policies.legacyPp.id];
      expect(rows.map((r) => r.document_version_id).sort()).to.deep.equal([...bound].sort());
      for (const row of rows) {
        expect(row.method).to.equal('registration');
        expect(row.actor).to.equal('self');
        expect(row.source_service).to.equal('libreone');
        expect(row.user_agent).to.equal('registration-test');
        expect(row.ip_address).to.exist;
        expect(row.consent_text_version).to.equal(consentTextVersion('es-mx'));
        expect(Math.abs(row.accepted_at.getTime() - now)).to.be.lessThan(60_000);
      }
    });
    it('should reject registration without consent and store nothing', async () => {
      for (const body of [
        { email: 'noconsent@libretexts.org', password: 'ThisIsASuperStrongPassword!' },
        { email: 'noconsent@libretexts.org', password: 'ThisIsASuperStrongPassword!', accept_terms: true, acknowledge_privacy: false },
      ]) {
        const response = await request(server).post('/api/v1/auth/register').send(body);
        expect(response.status).to.equal(400);
      }
      expect(await User.unscoped().count({ where: { email: 'noconsent@libretexts.org' } })).to.equal(0);
      expect(await EmailVerification.count({ where: { email: 'noconsent@libretexts.org' } })).to.equal(0);
    });
    it('should leave no user, verification or acceptance when the transaction fails', async () => {
      sinon.stub(PolicyAcceptance, 'bulkCreate').rejects(new Error('forced failure'));
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: 'rollback@libretexts.org', password: 'ThisIsASuperStrongPassword!', ...CONSENT });
      expect(response.status).to.equal(500);
      expect(await User.unscoped().count({ where: { email: 'rollback@libretexts.org' } })).to.equal(0);
      expect(await EmailVerification.count({ where: { email: 'rollback@libretexts.org' } })).to.equal(0);
      expect(await PolicyAcceptance.count()).to.equal(0);
    });
    it('should error on existing user', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({ email: 'info@libretexts.org', password: 'ThisIsASuperStrongPassword!', ...CONSENT });

      expect(response.status).to.equal(409);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '409',
        code: 'resource_conflict',
      });
    });
    it('should verify email using code and login', async () => {
      const cookie = await registerAndGetPendingCookie('info@libretexts.org');
      const user1 = await User.findOne({ where: { email: 'info@libretexts.org' } });

      const response = await request(server)
        .post('/api/v1/auth/verify-email')
        .set('Cookie', cookie)
        .send({ email: 'info@libretexts.org', code: await codeFor('info@libretexts.org') });

      expect(response.status).to.equal(200);
      expect(response.body?.data).to.deep.equal({ uuid: user1!.uuid });
      expect(response.get('Set-Cookie')).to.be.an('array').with.length(2);
      expect(response.get('Set-Cookie')[0]).to.contain('one_access=');
      expect(response.get('Set-Cookie')[1]).to.contain('one_signed=');
    });
    it('should fail to verify with incorrect code', async () => {
      const cookie = await registerAndGetPendingCookie('info@libretexts.org');

      const response = await request(server)
        .post('/api/v1/auth/verify-email')
        .set('Cookie', cookie)
        .send({ email: 'info@libretexts.org', code: 101101 });

      expect(response.status).to.equal(400);
      expect(response.get('Set-Cookie')).to.not.exist;
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
    });
    it('should complete registration', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .post('/api/v1/auth/complete-registration')
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(response?.body?.data).to.have.all.keys(['initSessionURL', 'uuid']);
      expect(response.get('Set-Cookie')).to.be.an('array').with.length(1);

      const updatedUser = await User.findOne({ where: { uuid: user1.uuid } });
      expect(updatedUser?.get('expired')).to.be.false;

      const defaultUserApps = await UserApplication.findAll({ where: { user_id: updatedUser?.uuid } });
      expect(defaultUserApps).to.have.lengthOf(2);
      expect(defaultUserApps.map((a) => a.get('application_id'))).to.have.deep.members([
        defaultApp1.get('id'),
        defaultApp2.get('id'),
      ]);

    });
    it('should not complete registration if user_type is student and student ID is missing', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        user_type: 'student',
      });

      const response = await request(server)
        .post('/api/v1/auth/complete-registration')
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(400);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });

    });
  });

  describe('Password Login', () => {
    const PASSWORD = 'ThisIsASuperStrongPassword!';
    const createPasswordUser = async (props: Partial<User> = {}) => User.create({
      uuid: uuidv4(),
      email: 'info@libretexts.org',
      password: await bcrypt.hash(PASSWORD, 10),
      ...props,
    });

    it('should return a CAS token URL and forward to the requested service', async () => {
      await createPasswordUser();
      const service = 'https://commons.libretexts.org/api/v1/oidc/libretexts';
      const response = await request(server)
        .post('/api/v1/auth/password-login')
        .send({ email: 'Info@LibreTexts.org', password: PASSWORD, service });

      expect(response.status).to.equal(200);
      const redirect = new URL(response.body.data.redirectURL);
      expect(redirect.pathname).to.equal('/cas/login');
      expect(redirect.searchParams.get('service')).to.match(/\/api\/v1\/auth\/cas-callback$/);
      expect(redirect.searchParams.get('token')).to.be.a('string').and.not.be.empty;
      const casState = (response.get('Set-Cookie') ?? []).find((c) => c.startsWith('cas_state='));
      expect(casState).to.exist;
      const state = JSON.parse(decodeURIComponent(casState!.split(';')[0].slice('cas_state='.length)));
      expect(new URL(state.redirectURI).searchParams.get('service')).to.equal(service);
    });

    it('should reject a wrong password', async () => {
      await createPasswordUser();
      const response = await request(server)
        .post('/api/v1/auth/password-login')
        .send({ email: 'info@libretexts.org', password: 'nope' });
      expect(response.status).to.equal(401);
      expect(response.get('Set-Cookie') ?? []).to.be.empty;
    });

    it('should reject a disabled account with the right password', async () => {
      await createPasswordUser({ disabled: true });
      const response = await request(server)
        .post('/api/v1/auth/password-login')
        .send({ email: 'info@libretexts.org', password: PASSWORD });
      expect(response.status).to.equal(403);
    });
  });

  describe('Session Management', () =>  {
    it('should redirect to CAS on init login', async () => {
      const response = await request(server).get('/api/v1/auth/login');

      expect(response.status).to.equal(302);
      expect(response.get('Set-Cookie')).to.be.an('array').with.length(1);
    });
    it('should clear session and redirect to SLO on logout', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .get('/api/v1/auth/logout')
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(302);
      expect(response.get('Set-Cookie')).to.be.an('array').with.length(2);
      expect(response.get('Set-Cookie')[0]).to.contain('one_access=;'); // cleared
      expect(response.get('Set-Cookie')[1]).to.contain('one_signed=;'); // cleared

    });
  });

  describe('Password Management', () => {
    it('should create reset token', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
  
      const response = await request(server)
        .post('/api/v1/auth/passwordrecovery')
        .send({ email: 'info@libretexts.org' });
  
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({ msg: 'Reset link sent.' });

      const foundToken = await ResetPasswordToken.findOne({ where: { uuid: user1.uuid } });
      expect(foundToken).to.exist;
      
      await foundToken?.destroy();
    });
    it('should send reset link when the address differs only by case', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .post('/api/v1/auth/passwordrecovery')
        .send({ email: 'Info@LibreTexts.ORG' });

      expect(response.status).to.equal(200);
      const foundToken = await ResetPasswordToken.findOne({ where: { uuid: user1.uuid } });
      expect(foundToken).to.exist;

      await foundToken?.destroy();
    });
    it('should never send a reset link to a look-alike address the lookup matched', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const typed = 'info@libretéxts.org';
      const sendStub = sinon.stub(MailController.prototype, 'send').resolves(true);

      try {
        const response = await request(server)
          .post('/api/v1/auth/passwordrecovery')
          .send({ email: typed });

        expect(response.status).to.equal(200);
        // Under an accent-insensitive collation the lookup matches user1; under an
        // accent-sensitive one it matches nothing. Either way the typed address must
        // never receive the link.
        const recipients = sendStub.args.flatMap(([params]) => params.destination.to ?? []);
        expect(recipients).to.not.include(typed);
        if (sendStub.called) {
          expect(recipients).to.deep.equal([user1.email]);
        }
      } finally {
        sendStub.restore();
        await ResetPasswordToken.destroy({ where: { uuid: user1.uuid } });
      }
    });
    it('should complete password reset', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const tokenValue = randomBytes(32).toString('hex');
      const now = new Date();
      now.setHours(now.getHours() + 1);
      const expires_at = Math.floor(now.getTime() / 1000);
      await ResetPasswordToken.create({
        token: tokenValue,
        expires_at,
        uuid: user1.uuid,
      });
  
      const response = await request(server)
        .post('/api/v1/auth/passwordrecovery/complete')
        .send({ token: tokenValue, password: 'ASuperStrongPassword!' });
  
      expect(response.status).to.equal(200);

      const updatedUser = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(updatedUser?.get('password')).to.be.a('string');
      
    });
    it('should error if reset token is expired', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const tokenValue = randomBytes(32).toString('hex');
      const now = new Date();
      now.setHours(now.getHours() - 1);
      const expires_at = Math.floor(now.getTime() / 1000);
      const token1 = await ResetPasswordToken.create({
        token: tokenValue,
        expires_at,
        uuid: user1.uuid,
      });
  
      const response = await request(server)
        .post('/api/v1/auth/passwordrecovery/complete')
        .send({ token: tokenValue, password: 'ASuperStrongPassword!' });
  
      expect(response.status).to.equal(400);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
      
      await token1.destroy();
    });
  });

});

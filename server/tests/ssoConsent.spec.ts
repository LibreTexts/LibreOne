import { after, afterEach, before, describe, it } from 'mocha';
import { expect } from 'chai';
import bcrypt from 'bcryptjs';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import request from 'supertest';
import type { PageContextServer } from 'vike/types';
import { server } from '..';
import policyPageHook from '../../pages/interrupt/policies/+onBeforeRender';
import {
  Application,
  APIUser,
  APIUserPermissionConfig,
  LoginEvent,
  PendingExternalProvision,
  PolicyAcceptance,
  PolicyDocumentVersion,
  User,
} from '../models';
import { holdExternalProfile, issueConsentToken } from '../services/ssoConsent';
import { recordAcceptances } from '../services/policies';
import { getProductionURL } from '../helpers';
import { seedLegacyAnd2026Policies, testAppData } from './test-helpers';

const SUB = 'google-sub-1234567890';
const EMAIL = 'sso-consent@example.edu';
const PROFILE = {
  external_idp: 'GoogleWorkspace',
  first_name: 'Sso',
  last_name: 'Student',
  avatar: 'https://example.edu/avatar.png',
  ip_address: '203.0.113.7',
};
const CONSENT = { accept_terms: true, acknowledge_privacy: true };

describe('Consent at account creation (SSO and auto-provision)', () => {
  const apiPassword = 'test-password';
  let apiUser: APIUser;

  before(async () => {
    await seedLegacyAnd2026Policies();
    apiUser = await APIUser.create({ username: 'cas-consent', password: await bcrypt.hash(apiPassword, 10) });
    await APIUserPermissionConfig.create({ api_user_id: apiUser.id, users_read: true, users_write: true });
  });
  afterEach(async () => {
    await PendingExternalProvision.destroy({ where: {} });
    await PolicyAcceptance.destroy({ where: {} });
    // cas-interrupt-check logs a login event, which blocks deleting the user (FK).
    await LoginEvent.destroy({ where: {} });
    await User.destroy({ where: {} });
  });
  after(async () => {
    await PolicyDocumentVersion.destroy({ where: {} });
    await APIUserPermissionConfig.destroy({ where: { api_user_id: apiUser.id } });
    await apiUser.destroy();
    if (server?.listening) server.close();
  });

  async function interruptFor(username: string, service = 'https://adapt.libretexts.org/cas') {
    return request(server)
      .get('/api/v1/auth/cas-interrupt-check')
      .query({ username, service, registeredService: 'https://adapt.libretexts.org/.*' })
      .auth(apiUser.username, apiPassword);
  }

  async function tokenFromInterrupt(): Promise<string> {
    const res = await interruptFor(SUB);
    return new URL(res.body.links.Continue).searchParams.get('t')!;
  }

  it('holds the profile without creating an account', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    expect(await User.count({ where: { email: EMAIL } })).to.equal(0);
    const pending = await PendingExternalProvision.findByPk(SUB);
    expect(pending?.email).to.equal(EMAIL);
    expect(pending!.expires_at.getTime() - Date.now()).to.be.within(29 * 60_000, 30 * 60_000 + 1000);
  });

  it('interrupts a held sub with a non-blocking redirect to /consent', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const res = await interruptFor(SUB);
    expect(res.status).to.equal(200);
    expect(res.body.interrupt).to.equal(true);
    expect(res.body.block).to.equal(false);
    expect(res.body.autoRedirect).to.equal(true);
    expect(new URL(res.body.links.Continue).pathname).to.equal('/consent');
  });

  it('still blocks an unknown username with no hold', async () => {
    const res = await interruptFor('never-seen-sub');
    expect(res.body.block).to.equal(true);
  });

  it('creates the account and both acceptances on accept, and consumes the hold', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const token = await tokenFromInterrupt();
    const res = await request(server).post('/api/v1/auth/consent/accept').send({ token, ...CONSENT });
    expect(res.status).to.equal(200);
    const redirect = new URL(res.body.data.redirectTo);
    expect(redirect.pathname).to.equal('/cas/clientredirect');
    expect(redirect.searchParams.get('client_name')).to.equal('GoogleWorkspace');
    expect(redirect.searchParams.get('service')).to.equal('https://adapt.libretexts.org/cas');

    const user = await User.findOne({ where: { external_subject_id: SUB } });
    expect(user?.email).to.equal(EMAIL);
    expect(user?.first_name).to.equal('Sso');
    const rows = await PolicyAcceptance.findAll({ where: { user_id: user!.uuid } });
    expect(rows.map((r) => r.document_type).sort()).to.deep.equal(['privacy_policy', 'terms_of_service']);
    expect(rows.every((r) => r.method === 'registration' && r.actor === 'self')).to.equal(true);
    expect(await PendingExternalProvision.count()).to.equal(0);
  });

  it('rejects accept without both acknowledgements', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const token = await tokenFromInterrupt();
    const res = await request(server).post('/api/v1/auth/consent/accept').send({ token, accept_terms: true });
    expect(res.status).to.equal(400);
    expect(await User.count({ where: { email: EMAIL } })).to.equal(0);
  });

  it('discards the profile on decline', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const token = await tokenFromInterrupt();
    const res = await request(server).post('/api/v1/auth/consent/decline').send({ token });
    expect(res.status).to.equal(200);
    expect(await PendingExternalProvision.count()).to.equal(0);
    expect(await User.count({ where: { email: EMAIL } })).to.equal(0);
    expect(await PolicyAcceptance.count()).to.equal(0);
  });

  it('rejects a reused token', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const token = await tokenFromInterrupt();
    await request(server).post('/api/v1/auth/consent/accept').send({ token, ...CONSENT });
    const again = await request(server).post('/api/v1/auth/consent/accept').send({ token, ...CONSENT });
    expect(again.status).to.equal(400);
    expect(await User.count({ where: { email: EMAIL } })).to.equal(1);
  });

  it('rejects a superseded token', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const first = await tokenFromInterrupt();
    await tokenFromInterrupt();
    const res = await request(server).post('/api/v1/auth/consent/accept').send({ token: first, ...CONSENT });
    expect(res.status).to.equal(400);
    expect(await User.count({ where: { email: EMAIL } })).to.equal(0);
  });

  it('rejects a token for an expired hold', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const pending = (await PendingExternalProvision.findByPk(SUB))!;
    const token = await issueConsentToken(pending, null);
    await pending.update({ expires_at: new Date(Date.now() - 1000) });
    const res = await request(server).post('/api/v1/auth/consent/accept').send({ token, ...CONSENT });
    expect(res.status).to.equal(400);
    expect(await User.count({ where: { email: EMAIL } })).to.equal(0);
  });

  it('records institution acceptances for an auto-provisioned account', async () => {
    const res = await request(server)
      .post('/api/v1/auth/auto-provision')
      .auth(apiUser.username, apiPassword)
      .send({
        email: 'lti-student@example.edu',
        first_name: 'Lti',
        last_name: 'Student',
        user_type: 'student',
        time_zone: 'America/Los_Angeles',
      });
    expect(res.status).to.equal(200);
    const rows = await PolicyAcceptance.findAll({ where: { user_id: res.body.central_identity_id } });
    expect(rows).to.have.length(2);
    expect(rows.every((r) => r.method === 'institution' && r.actor === 'institution')).to.equal(true);
  });

  describe('policy gate', () => {
    const EFFECTIVE = new Date('2026-12-30T00:00:00Z');
    let clock: sinon.SinonFakeTimers | undefined;

    afterEach(() => {
      clock?.restore();
      clock = undefined;
      sinon.restore();
    });

    async function settledUser() {
      return User.create({
        uuid: uuidv4(),
        email: `settled-${uuidv4()}@example.edu`,
        disabled: false,
        registration_complete: true,
      });
    }

    const at = (date: Date) => {
      clock = sinon.useFakeTimers({ now: date, toFake: ['Date'] });
    };

    it('redirects a required user to the policy page, keeping the service', async () => {
      const user = await settledUser();
      at(EFFECTIVE);
      const res = await interruptFor(user.email);
      expect(res.body.interrupt).to.equal(true);
      expect(res.body.block).to.equal(false);
      expect(res.body.ssoEnabled).to.equal(true);
      const go = new URL(res.body.links.Go);
      expect(go.pathname).to.equal('/interrupt/policies');
      expect(go.searchParams.get('service_url')).to.equal('https://adapt.libretexts.org/cas');
    });

    it('leaves LibreOne\'s own sign-in to the SSR gate, so the policy page can get a session', async () => {
      const user = await settledUser();
      at(EFFECTIVE);
      const res = await request(server)
        .get('/api/v1/auth/cas-interrupt-check')
        .query({ username: user.email, registeredService: `${getProductionURL()}/api/v1/auth/cas-callback` })
        .auth(apiUser.username, apiPassword);
      expect(res.body.interrupt).to.equal(false);
    });

    it('falls back to /home for a return path that normalizes to another origin', async () => {
      const user = await settledUser();
      at(EFFECTIVE);
      const returnTo = async (service_url: string) => {
        const res = await policyPageHook({
          user: { uuid: user.uuid },
          urlOriginal: '/interrupt/policies',
          urlParsed: { search: { service_url } },
        } as unknown as PageContextServer);
        return (res.pageContext as { pageProps: { returnTo: string } }).pageProps.returnTo;
      };
      expect(await returnTo('/.//evil.com')).to.equal('/home');
      expect(await returnTo('/a/..//evil.com')).to.equal('/home');
      expect(await returnTo('/profile?tab=1')).to.equal('/profile?tab=1');
    });

    it('resumes an OAuth authorize URL but sends a bare service callback to the app', async () => {
      const user = await settledUser();
      at(EFFECTIVE);
      const app = await Application.create(testAppData({
        main_url: 'https://commons.libretexts.org',
        cas_service_url: 'https://commons.libretexts.org/api/v1/oidc/libretexts',
      }));
      const returnTo = async (service_url: string) => {
        const res = await policyPageHook({
          user: { uuid: user.uuid },
          urlOriginal: '/interrupt/policies',
          urlParsed: { search: { service_url } },
        } as unknown as PageContextServer);
        return (res.pageContext as { pageProps: { returnTo: string } }).pageProps.returnTo;
      };
      try {
        const authorize = `https://sso.libretexts.org/cas/oidc/authorize?${new URLSearchParams({
          client_id: 'commons',
          redirect_uri: app.cas_service_url,
          state: 'abc',
        })}`;
        expect(await returnTo(authorize)).to.equal(authorize);
        expect(await returnTo(app.cas_service_url)).to.equal('https://commons.libretexts.org');
        expect(await returnTo('https://unregistered.libretexts.org/cb')).to.equal('/home');
        await app.update({ login_url: 'https://commons.libretexts.org/api/v1/auth/login' });
        expect(await returnTo(app.cas_service_url)).to.equal('https://commons.libretexts.org/api/v1/auth/login');
      } finally {
        await app.destroy();
      }
    });

    it('does not gate one second before effective_at', async () => {
      const user = await settledUser();
      at(new Date(EFFECTIVE.getTime() - 1000));
      const res = await interruptFor(user.email);
      expect(res.body.links?.Go ?? '').to.not.include('/interrupt/policies');
    });

    it('does not gate a user who accepted the new versions', async () => {
      const user = await settledUser();
      at(EFFECTIVE);
      const ids = (await PolicyDocumentVersion.findAll({ where: { version_label: '2026-11-30' } })).map((v) => v.id);
      await recordAcceptances({
        userId: user.uuid,
        versionIds: ids,
        method: 'reacceptance_prompt',
        actor: 'self',
        sourceService: 'libreone',
      });
      const res = await interruptFor(user.email);
      expect(res.body.links?.Go ?? '').to.not.include('/interrupt/policies');
    });

    it('fails closed when the status lookup throws', async () => {
      const user = await settledUser();
      sinon.stub(PolicyAcceptance, 'findAll').rejects(new Error('db down'));
      const res = await interruptFor(user.email);
      expect(res.status).to.equal(200);
      expect(res.body.interrupt).to.equal(true);
      expect(res.body.block).to.equal(true);
      expect(res.body.message).to.include('try again shortly');
    });
  });

  it('rejects a forged token', async () => {
    await holdExternalProfile(SUB, EMAIL, PROFILE);
    const res = await request(server).post('/api/v1/auth/consent/accept').send({ token: 'not.a.jwt', ...CONSENT });
    expect(res.status).to.equal(400);
  });
});

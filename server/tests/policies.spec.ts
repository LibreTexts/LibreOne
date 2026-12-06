import { after, afterEach, before, describe, it } from 'mocha';
import { expect } from 'chai';
import bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { server } from '..';
import {
  APIUser,
  APIUserPermissionConfig,
  PolicyAcceptance,
  PolicyAdminAccessLog,
  PolicyDocumentVersion,
  PolicyNotification,
  User,
} from '../models';
import {
  getBindingVersions,
  getPolicyStatus,
  PolicyValidationError,
  recordAcceptances,
} from '../services/policies';
import {
  createSessionCookiesForTest,
  destroyTestSessions,
  publishTestVersion,
  seedLegacyAnd2026Policies as seedLegacyAnd2026,
} from './test-helpers';

const D = (iso: string) => new Date(iso);

const statusOf = async (userId: string, now: Date) => Object.fromEntries(
  (await getPolicyStatus(userId, now)).map((s) => [s.document_type, s.status]),
);

describe('policies service', () => {
  afterEach(async () => {
    await PolicyAcceptance.destroy({ where: {} });
    await PolicyDocumentVersion.destroy({ where: {} });
  });
  after(async () => {
    if (server?.listening) server.close();
  });

  describe('publishVersion', () => {
    it('stores the SHA-256 of the stored content', async () => {
      const v = await publishTestVersion('privacy_policy', 'v1', D('2026-01-01'), D('2026-01-01'), false);
      const reloaded = await PolicyDocumentVersion.findByPk(v.id);
      const expected = createHash('sha256').update(reloaded!.content, 'utf8').digest('hex');
      expect(reloaded!.content_sha256).to.equal(expected);
    });

    it('rejects effective_at before published_at and stores nothing', async () => {
      let err: unknown;
      try {
        await publishTestVersion('privacy_policy', 'bad', D('2026-02-01'), D('2026-01-01'), true);
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(PolicyValidationError);
      expect(await PolicyDocumentVersion.count()).to.equal(0);
    });
  });

  describe('getBindingVersions', () => {
    it('binds new registrations to the published version before it takes effect', async () => {
      const { tos, legacyTos } = await seedLegacyAnd2026();
      const b = await getBindingVersions(D('2026-12-10T00:00:00Z'));
      expect(b.terms_of_service.current?.id).to.equal(tos.id);
      expect(b.terms_of_service.required).to.equal(null);
      expect(b.terms_of_service.pending?.id).to.equal(tos.id);
      expect(legacyTos.requires_reacceptance).to.equal(false);
    });

    it('requires the material version from effective_at on', async () => {
      const { tos } = await seedLegacyAnd2026();
      const before = await getBindingVersions(D('2026-12-29T23:59:59Z'));
      const at = await getBindingVersions(D('2026-12-30T00:00:00Z'));
      expect(before.terms_of_service.required).to.equal(null);
      expect(at.terms_of_service.required?.id).to.equal(tos.id);
      expect(at.terms_of_service.pending).to.equal(null);
    });
  });

  describe('getPolicyStatus', () => {
    it('gates nobody when only the non-material seeds exist', async () => {
      await publishTestVersion('terms_of_service', '2020-10-15', D('2020-10-15'), D('2020-10-15'), false);
      await publishTestVersion('privacy_policy', '2021-01-01', D('2021-01-01'), D('2021-01-01'), false);
      expect(await statusOf(uuidv4(), D('2026-11-20'))).to.deep.equal({
        privacy_policy: 'current',
        terms_of_service: 'current',
      });
    });

    it('is pending before and required from the effective date', async () => {
      await seedLegacyAnd2026();
      const user = uuidv4();
      expect((await statusOf(user, D('2026-12-29T23:59:59Z'))).privacy_policy).to.equal('pending');
      expect((await statusOf(user, D('2026-12-30T00:00:00Z'))).privacy_policy).to.equal('required');
    });

    it('treats early acceptance as current after the effective date', async () => {
      const { tos, pp } = await seedLegacyAnd2026();
      const user = uuidv4();
      await recordAcceptances({
        userId: user,
        versionIds: [tos.id, pp.id],
        method: 'early_acceptance',
        actor: 'self',
        sourceService: 'libreone',
        now: D('2026-12-05T00:00:00Z'),
      });
      expect(await statusOf(user, D('2027-01-05T00:00:00Z'))).to.deep.equal({
        privacy_policy: 'current',
        terms_of_service: 'current',
      });
    });

    it('does not change status for a non-material version', async () => {
      const { tos, pp } = await seedLegacyAnd2026();
      const user = uuidv4();
      await recordAcceptances({
        userId: user, versionIds: [tos.id, pp.id], method: 'registration', actor: 'self', sourceService: 'libreone',
        now: D('2026-12-01T00:00:00Z'),
      });
      await publishTestVersion('privacy_policy', '2027-02-01', D('2027-02-01'), D('2027-02-01'), false);
      expect(await statusOf(user, D('2027-03-01'))).to.deep.equal({
        privacy_policy: 'current',
        terms_of_service: 'current',
      });
    });

    it('requires institution-only users to acknowledge for themselves', async () => {
      const { tos, pp } = await seedLegacyAnd2026();
      const user = uuidv4();
      await recordAcceptances({
        userId: user, versionIds: [tos.id, pp.id], method: 'institution', actor: 'institution', sourceService: 'adapt',
        now: D('2026-12-01T00:00:00Z'),
      });
      const statuses = await getPolicyStatus(user, D('2026-12-02T00:00:00Z'));
      expect(statuses.map((s) => s.status)).to.deep.equal(['required', 'required']);
      expect(statuses.find((s) => s.document_type === 'terms_of_service')?.required_version?.id).to.equal(tos.id);

      await recordAcceptances({
        userId: user, versionIds: [tos.id, pp.id], method: 'reacceptance_prompt', actor: 'self', sourceService: 'libreone',
        now: D('2026-12-02T00:00:00Z'),
      });
      expect(await statusOf(user, D('2026-12-03T00:00:00Z'))).to.deep.equal({
        privacy_policy: 'current',
        terms_of_service: 'current',
      });
    });

    it('treats legacy users with no records as current before anything material takes effect', async () => {
      await publishTestVersion('terms_of_service', '2020-10-15', D('2020-10-15'), D('2020-10-15'), false);
      await publishTestVersion('privacy_policy', '2021-01-01', D('2021-01-01'), D('2021-01-01'), false);
      expect(await statusOf(uuidv4(), D('2026-11-29'))).to.deep.equal({
        privacy_policy: 'current',
        terms_of_service: 'current',
      });
    });
  });

  describe('public endpoints', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('GET /policies/current lists a future-effective material version as pending', async () => {
      const legacy = await publishTestVersion('privacy_policy', 'legacy', new Date(Date.now() - 365 * DAY), new Date(Date.now() - 365 * DAY), false);
      const next = await publishTestVersion('privacy_policy', 'next', new Date(Date.now() - DAY), new Date(Date.now() + 30 * DAY), true);
      const res = await request(server).get('/api/v1/policies/current');
      expect(res.status).to.equal(200);
      const pp = res.body.data.find((d) => d.document_type === 'privacy_policy');
      expect(pp.current.id).to.equal(next.id);
      expect(pp.pending.id).to.equal(next.id);
      expect(pp.pending.change_summary).to.equal('Test change');
      expect(pp.current).to.not.have.property('content');
      expect(legacy.id).to.not.equal(next.id);
    });

    it('GET /policies/versions lists history newest first', async () => {
      const older = await publishTestVersion('privacy_policy', '2021-01-01', D('2021-01-01'), D('2021-01-01'), false);
      const newer = await publishTestVersion('privacy_policy', '2026-11-30', D('2026-11-30'), D('2026-12-30'), true);
      await publishTestVersion('terms_of_service', '2020-10-15', D('2020-10-15'), D('2020-10-15'), false);
      const res = await request(server).get('/api/v1/policies/versions').query({ type: 'privacy_policy' });
      expect(res.status).to.equal(200);
      expect(res.body.data.map((v) => v.id)).to.deep.equal([newer.id, older.id]);
    });

    it('GET /policies/versions rejects an unknown type', async () => {
      const res = await request(server).get('/api/v1/policies/versions').query({ type: 'cookies' });
      expect(res.status).to.equal(400);
    });
  });

  describe('/users/me policy endpoints', () => {
    const DAY = 24 * 60 * 60 * 1000;
    afterEach(async () => {
      await destroyTestSessions();
      await User.destroy({ where: {} });
    });

    async function signedInUser() {
      const user = await User.create({ uuid: uuidv4(), email: `${uuidv4()}@example.com`, disabled: false });
      return { user, cookies: await createSessionCookiesForTest(user.uuid) };
    }

    it('requires a signed-in user', async () => {
      const res = await request(server).get('/api/v1/users/me/policy-status');
      expect(res.status).to.equal(401);
    });

    it('returns one entry per document type', async () => {
      const { cookies } = await signedInUser();
      const res = await request(server).get('/api/v1/users/me/policy-status').set('Cookie', cookies);
      expect(res.status).to.equal(200);
      expect(res.body.data.map((s) => s.document_type).sort()).to.deep.equal(['privacy_policy', 'terms_of_service']);
    });

    it('records one row for a repeated acceptance and ignores client time and IP', async () => {
      const v = await publishTestVersion('privacy_policy', 'now', new Date(Date.now() - DAY), new Date(Date.now() - DAY), true);
      const { user, cookies } = await signedInUser();
      const body = { document_version_ids: [v.id], accepted_at: '1999-01-01T00:00:00Z', ip_address: '198.51.100.9' };
      const first = await request(server).post('/api/v1/users/me/policy-acceptances').set('Cookie', cookies).send(body);
      const second = await request(server).post('/api/v1/users/me/policy-acceptances').set('Cookie', cookies).send(body);
      expect(first.status).to.equal(200);
      expect(second.status).to.equal(200);
      const rows = await PolicyAcceptance.findAll({ where: { user_id: user.uuid } });
      expect(rows).to.have.length(1);
      expect(rows[0].accepted_at.getFullYear()).to.not.equal(1999);
      expect(rows[0].ip_address).to.not.equal('198.51.100.9');
      expect(rows[0].method).to.equal('reacceptance_prompt');
    });

    it('records early_acceptance for a version not yet in effect', async () => {
      const v = await publishTestVersion('privacy_policy', 'soon', new Date(Date.now() - DAY), new Date(Date.now() + 30 * DAY), true);
      const { user, cookies } = await signedInUser();
      await request(server).post('/api/v1/users/me/policy-acceptances').set('Cookie', cookies).send({ document_version_ids: [v.id] });
      const row = await PolicyAcceptance.findOne({ where: { user_id: user.uuid } });
      expect(row?.method).to.equal('early_acceptance');
    });

    it('rejects an unpublished version', async () => {
      const v = await publishTestVersion('privacy_policy', 'future', new Date(Date.now() + DAY), new Date(Date.now() + 30 * DAY), true);
      const { user, cookies } = await signedInUser();
      const res = await request(server).post('/api/v1/users/me/policy-acceptances').set('Cookie', cookies).send({ document_version_ids: [v.id] });
      expect(res.status).to.equal(400);
      expect(await PolicyAcceptance.count({ where: { user_id: user.uuid } })).to.equal(0);
    });

    it('blocks a required user on other API routes until they accept', async () => {
      const v = await publishTestVersion('privacy_policy', 'now', new Date(Date.now() - DAY), new Date(Date.now() - DAY), true);
      const { user, cookies } = await signedInUser();

      const blocked = await request(server).get(`/api/v1/users/${user.uuid}/organizations`).set('Cookie', cookies);
      expect(blocked.status).to.equal(403);
      expect(blocked.body.errors[0].code).to.equal('policy_acceptance_required');

      // Own record stays open so a decliner can still opt out or delete.
      const self = await request(server).get(`/api/v1/users/${user.uuid}`).set('Cookie', cookies);
      expect(self.status).to.equal(200);

      const status = await request(server).get('/api/v1/users/me/policy-status').set('Cookie', cookies);
      expect(status.status).to.equal(200);
      const accept = await request(server).post('/api/v1/users/me/policy-acceptances').set('Cookie', cookies).send({ document_version_ids: [v.id] });
      expect(accept.status).to.equal(200);

      const after = await request(server).get(`/api/v1/users/${user.uuid}/organizations`).set('Cookie', cookies);
      expect(after.status).to.equal(200);
    });
  });

  describe('evidence API', () => {
    const PASSWORD = 'evidence-pass';
    let reader: APIUser;
    let writer: APIUser;
    let outsider: APIUser;

    before(async () => {
      const hash = await bcrypt.hash(PASSWORD, 10);
      [reader, writer, outsider] = await Promise.all(['ev-reader', 'ev-writer', 'ev-outsider']
        .map((username) => APIUser.create({ username, password: hash })));
      await APIUserPermissionConfig.bulkCreate([
        { api_user_id: reader.id, policies_read: true },
        { api_user_id: writer.id, policies_write: true },
        { api_user_id: outsider.id, users_read: true },
      ]);
    });
    afterEach(async () => {
      await PolicyAdminAccessLog.destroy({ where: {} });
      await PolicyNotification.destroy({ where: {} });
      await destroyTestSessions();
      await User.destroy({ where: {} });
    });
    after(async () => {
      await APIUserPermissionConfig.destroy({ where: { api_user_id: [reader.id, writer.id, outsider.id] } });
      await APIUser.destroy({ where: { id: [reader.id, writer.id, outsider.id] } });
    });

    const as = (u: APIUser) => (r: request.Test) => r.auth(u.username, PASSWORD);

    async function acceptedAt(...isoTimes: string[]) {
      const v = await publishTestVersion('privacy_policy', 'v', D('2026-01-01T00:00:00Z'), D('2026-01-01T00:00:00Z'), true);
      for (const iso of isoTimes) {
        await recordAcceptances({
          userId: uuidv4(), versionIds: [v.id], method: 'reacceptance_prompt', actor: 'self', sourceService: 'libreone', now: D(iso),
        });
      }
      return v;
    }

    it('rejects callers without policies:read, including signed-in end users', async () => {
      const user = await User.create({ uuid: uuidv4(), email: 'end@example.com', disabled: false });
      const cookies = await createSessionCookiesForTest(user.uuid);
      const asUser = await request(server).get('/api/v1/policies/admin/coverage').set('Cookie', cookies);
      const asOutsider = await as(outsider)(request(server).get('/api/v1/policies/admin/coverage'));
      const asWriter = await as(writer)(request(server).get('/api/v1/policies/admin/acceptances.csv?from=2026-01-01&to=2026-12-31'));
      expect([asUser.status, asOutsider.status, asWriter.status]).to.deep.equal([403, 403, 403]);
      expect(await PolicyAdminAccessLog.count()).to.equal(0);
    });

    it('exports exactly the acceptances inside the inclusive day range, and logs the call', async () => {
      await acceptedAt('2026-11-29T23:59:59Z', '2026-11-30T00:00:00Z', '2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z');
      const res = await as(reader)(request(server)
        .get('/api/v1/policies/admin/acceptances.csv?from=2026-11-30&to=2026-12-31')
        .set('X-User-ID', 'admin-uuid'));
      expect(res.status).to.equal(200);
      expect(res.headers['content-type']).to.include('text/csv');
      const lines = res.text.trim().split('\r\n');
      expect(lines[0].split(',')).to.include.members(['user_id', 'content_sha256', 'accepted_at', 'ip_address']);
      expect(lines.slice(1).map((l) => l.split(',')[5]).sort()).to.deep.equal(['2026-11-30T00:00:00.000Z', '2026-12-31T23:59:59.000Z']);

      const logs = await PolicyAdminAccessLog.findAll();
      expect(logs).to.have.length(1);
      expect(logs[0].api_user_id).to.equal(reader.id);
      expect(logs[0].actor_user_uuid).to.equal('admin-uuid');
      expect(logs[0].params).to.deep.equal({ from: '2026-11-30', to: '2026-12-31' });
    });

    it('rejects impossible days with 400', async () => {
      const bad = await Promise.all(['from=2026-13-01&to=2026-12-31', 'from=2026-02-30&to=2026-12-31'].map((q) => (
        as(reader)(request(server).get(`/api/v1/policies/admin/acceptances.csv?${q}`))
      )));
      expect(bad.map((r) => r.status)).to.deep.equal([400, 400]);
    });

    it('exports the send log for a month with message ids and status', async () => {
      const row = (sent_at: string, provider_message_id: string) => ({
        user_id: uuidv4(), release_key: '1,2', document_version_ids: [1, 2], channel: 'email', template_version: 'x'.repeat(64),
        sent_at: D(sent_at), provider_message_id, status: 'delivered',
      });
      await PolicyNotification.bulkCreate([row('2026-10-31T23:00:00Z', 'oct'), row('2026-11-15T00:00:00Z', 'nov'), row('2026-12-01T00:00:00Z', 'dec')]);
      const res = await as(reader)(request(server).get('/api/v1/policies/admin/notifications.csv?from=2026-11-01&to=2026-11-30'));
      const lines = res.text.trim().split('\r\n');
      expect(lines).to.have.length(2);
      expect(lines[1]).to.include('nov').and.include('delivered');
      expect(await PolicyAdminAccessLog.count()).to.equal(1);
    });

    it('neutralizes spreadsheet formulas in exported fields', async () => {
      const v = await publishTestVersion('privacy_policy', 'v', D('2026-01-01T00:00:00Z'), D('2026-01-01T00:00:00Z'), true);
      await recordAcceptances({
        userId: null, versionIds: [v.id], method: 'form_acknowledgement', actor: 'self', sourceService: 'store',
        email: '=HYPERLINK("x")@example.com', now: D('2026-12-01T00:00:00Z'),
      });
      const res = await as(reader)(request(server).get('/api/v1/policies/admin/acceptances.csv?from=2026-12-01&to=2026-12-01'));
      expect(res.text).to.include('"\'=HYPERLINK(""x"")@example.com"');
    });

    it('returns a user\'s full history newest first', async () => {
      const userId = uuidv4();
      const old = await publishTestVersion('privacy_policy', 'old', D('2025-01-01T00:00:00Z'), D('2025-01-01T00:00:00Z'), true);
      const neu = await publishTestVersion('privacy_policy', 'new', D('2026-01-01T00:00:00Z'), D('2026-01-01T00:00:00Z'), true);
      await recordAcceptances({ userId, versionIds: [old.id], method: 'registration', actor: 'self', sourceService: 'libreone', now: D('2025-02-01T00:00:00Z') });
      await recordAcceptances({ userId, versionIds: [neu.id], method: 'reacceptance_prompt', actor: 'self', sourceService: 'libreone', now: D('2026-02-01T00:00:00Z') });
      const res = await as(reader)(request(server).get(`/api/v1/policies/admin/users/${userId}/acceptances`));
      expect(res.body.data.map((r) => r.document_version_id)).to.deep.equal([neu.id, old.id]);
      expect(res.body.data[0]).to.include.keys('content_sha256', 'ip_address', 'user_agent', 'method', 'actor');
    });

    it('counts every active user exactly once per type in coverage', async () => {
      await seedLegacyAnd2026();
      await Promise.all([1, 2, 3].map(() => User.create({ uuid: uuidv4(), email: `${uuidv4()}@example.com`, disabled: false, expired: false })));
      await User.create({ uuid: uuidv4(), email: 'gone@example.com', disabled: true, expired: false });
      const res = await as(reader)(request(server).get('/api/v1/policies/admin/coverage'));
      expect(res.status).to.equal(200);
      for (const c of res.body.data) {
        expect(c.total).to.equal(3);
        expect(c.current + c.pending + c.required).to.equal(c.total);
      }
    });

    it('records a signed-out form acknowledgement against the current Privacy Policy', async () => {
      await seedLegacyAnd2026();
      const currentPrivacy = (await getBindingVersions()).privacy_policy.current!;
      const res = await as(writer)(request(server).post('/api/v1/policies/admin/form-acknowledgements').send({
        acknowledged: true, form_id: 'store-checkout', source_service: 'store', related_ref: 'order-123',
        email: 'guest@example.com', ip_address: '203.0.113.9', user_agent: 'Browser/1.0',
      }));
      expect(res.status).to.equal(201);
      const row = await PolicyAcceptance.findOne({ where: { related_ref: 'order-123' } });
      expect(row?.user_id).to.equal(null);
      expect(row?.method).to.equal('form_acknowledgement');
      expect(row?.email).to.equal('guest@example.com');
      expect(row?.document_version_id).to.equal(currentPrivacy.id);
      expect(row?.content_sha256).to.equal((await PolicyDocumentVersion.findByPk(currentPrivacy.id))?.content_sha256);
    });

    it('rejects a form acknowledgement whose flag is missing or false', async () => {
      await seedLegacyAnd2026();
      const base = { form_id: 'store-checkout', source_service: 'store', email: 'guest@example.com' };
      const missing = await as(writer)(request(server).post('/api/v1/policies/admin/form-acknowledgements').send(base));
      const falsy = await as(writer)(request(server).post('/api/v1/policies/admin/form-acknowledgements').send({ ...base, acknowledged: false }));
      expect([missing.status, falsy.status]).to.deep.equal([400, 400]);
      expect(await PolicyAcceptance.count()).to.equal(0);
    });
  });

  describe('recordAcceptances', () => {
    it('is idempotent per user and version', async () => {
      const { tos } = await seedLegacyAnd2026();
      const user = uuidv4();
      const params = {
        userId: user, versionIds: [tos.id], method: 'registration' as const, actor: 'self' as const,
        sourceService: 'libreone', now: D('2026-12-01T00:00:00Z'),
      };
      await recordAcceptances(params);
      await recordAcceptances(params);
      expect(await PolicyAcceptance.count({ where: { user_id: user, document_version_id: tos.id } })).to.equal(1);
    });

    it('rejects an unpublished version and writes nothing', async () => {
      const { tos } = await seedLegacyAnd2026();
      let err: unknown;
      try {
        await recordAcceptances({
          userId: uuidv4(), versionIds: [tos.id], method: 'early_acceptance', actor: 'self', sourceService: 'libreone',
          now: D('2026-11-29T00:00:00Z'),
        });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(PolicyValidationError);
      expect(await PolicyAcceptance.count()).to.equal(0);
    });

    it('keeps acceptance records when the user is deleted', async () => {
      const { tos, pp } = await seedLegacyAnd2026();
      const user = await User.create({ uuid: uuidv4(), email: `${uuidv4()}@example.com` });
      await recordAcceptances({
        userId: user.uuid, versionIds: [tos.id, pp.id], method: 'registration', actor: 'self', sourceService: 'libreone',
        now: D('2026-12-01T00:00:00Z'),
      });
      await user.destroy();
      expect(await PolicyAcceptance.count({ where: { user_id: user.uuid } })).to.equal(2);
    });

    it('stamps content hash and server time', async () => {
      const { pp } = await seedLegacyAnd2026();
      const user = uuidv4();
      const now = D('2026-12-01T12:00:00Z');
      await recordAcceptances({
        userId: user, versionIds: [pp.id], method: 'registration', actor: 'self', sourceService: 'libreone',
        ipAddress: '203.0.113.5', userAgent: 'test-agent', now,
      });
      const row = await PolicyAcceptance.findOne({ where: { user_id: user } });
      expect(row?.content_sha256).to.equal(pp.content_sha256);
      expect(row?.accepted_at.getTime()).to.equal(now.getTime());
      expect(row?.ip_address).to.equal('203.0.113.5');
      expect(row?.document_type).to.equal('privacy_policy');
    });
  });
});

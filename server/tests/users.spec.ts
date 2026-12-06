import fs from 'fs';
import path, { dirname } from 'path';
import { fileURLToPath } from 'url';
import _ from 'lodash';
import { after, afterEach, describe, it } from 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';
import { mockClient } from 'aws-sdk-client-mock';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import axios, { AxiosError } from 'axios';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import { Op } from 'sequelize';
import { server } from '..';
import {
  AccessRequest,
  APIUser,
  APIUserPermissionConfig,
  Application,
  EmailVerification,
  Organization,
  OrganizationSystem,
  PolicyDocumentVersion,
  ResetPasswordToken,
  Session,
  User,
  UserApplication,
  UserNote,
  UserOrganization,
  VerificationRequest,
} from '../models';
import { DEFAULT_AVATAR, syncIdPAvatar } from '../controllers/UserController';
import { EmailVerificationController } from '../controllers/EmailVerificationController';
import { EventSubscriberEmitter, withUserOrganizations } from '../events/EventSubscriberEmitter';
import { createSessionCookiesForTest, destroyTestSessions, publishTestVersion, testAppData } from './test-helpers';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('Users', async () => {
  let application1: Application;
  let application2: Application;
  let mainAPIUser: APIUser;
  let mainAPIUserUsername: string;
  let mainAPIUserHashedPassword: string;
  const mainAPIUserPassword = 'test-password';
  let passwordResetAPIUser: APIUser;
  let passwordResetAPIUserUsername: string;
  const passwordResetAPIUserPassword = 'test-password';

  before(async () => {
    [application1, application2] = await Application.bulkCreate([
      testAppData(),
      testAppData({ name: 'AppTwo', app_type: 'library' }),
    ]);
    mainAPIUserHashedPassword = await bcrypt.hash(mainAPIUserPassword, 10);
    mainAPIUser = await APIUser.create({
      username: 'apiuser1',
      password: mainAPIUserHashedPassword,
    });
    mainAPIUserUsername = mainAPIUser.get('username');
    await APIUserPermissionConfig.create({
      api_user_id: mainAPIUser.id,
      api_users_read: true,
      api_users_write: true,
      applications_read: true,
      applications_write: true,
      organizations_read: true,
      organizations_write: true,
      users_read: true,
      users_write: true,
    });

    // Identical to mainAPIUser, plus the permission that gates admin password resets.
    passwordResetAPIUser = await APIUser.create({
      username: 'apiuser-passwordreset',
      password: await bcrypt.hash(passwordResetAPIUserPassword, 10),
    });
    passwordResetAPIUserUsername = passwordResetAPIUser.get('username');
    await APIUserPermissionConfig.create({
      api_user_id: passwordResetAPIUser.id,
      users_read: true,
      users_write: true,
      user_passwords_write: true,
    });
  });
  afterEach(async () => {
    await destroyTestSessions();
    await UserNote.destroy({ where: {} });
    await ResetPasswordToken.destroy({ where: {} });
    await UserOrganization.destroy({ where: {} });
    await User.destroy({ where: {} });
    await Organization.destroy({ where: {} });
    await OrganizationSystem.destroy({ where: {} });
  });
  after(async () => {
    await destroyTestSessions();
    await UserNote.destroy({ where: {} });
    await ResetPasswordToken.destroy({ where: {} });
    await VerificationRequest.destroy({ where: { } });
    await AccessRequest.destroy({ where: {} });
    await APIUser.destroy({ where: {} });
    await Application.destroy({ where: {} });
    await EmailVerification.destroy({ where: {} });
    await User.destroy({ where: {} });
    await Organization.destroy({ where: {} });
    await OrganizationSystem.destroy({ where: {} });
    if (server?.listening) {
      server.close();
    }
  });

  describe('CREATE', () => {
    it('should create user email change request', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/email-change`)
        .send({ email: 'info+new@libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(200);

      const emailVerify1 = await EmailVerification.findOne({
        where: {
          [Op.and]: [
            { user_id: user1.uuid },
            { email: 'info+new@libretexts.org' },
          ],
        },
      });
      expect(emailVerify1).to.exist;
      expect(emailVerify1?.get('code')).to.be.greaterThan(99999);
      await emailVerify1?.destroy();
    });
    it('should prevent email change to existing address', async () => {
      await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const user2 = await User.create({
        uuid: uuidv4(),
        email: 'info2@libretexts.org',
        disabled: false,
        expired: false,
      });

      const response = await request(server)
        .post(`/api/v1/users/${user2.uuid}/email-change`)
        .send({ email: 'info2@libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user2.uuid));
      
      expect(response.status).to.equal(400);

      const emailVerify1 = await EmailVerification.findOne({
        where: {
          [Op.and]: [
            { user_id: user2.uuid },
            { email: 'info2@libretexts.org' },
          ],
        },
      });
      expect(emailVerify1).to.not.exist;
    });
    it('should create user application', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/applications`)
        .send({ application_id: application1.id })
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      expect(response.status).to.equal(200);
      expect(response.body?.data).to.deep.equal({
        uuid: user1.uuid,
        application_id: application1.id,
      });
    });
    it('should not allow user to create user application', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/applications`)
        .send({ application_id: application1.id })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(403);
    });
    it('should create user verification request (without applications)', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        user_type: 'instructor',
        verify_status: 'not_attempted',
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/verification-request`)
        .send({ bio_url: 'https://libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(201);

      const foundRequest = await VerificationRequest.findOne({ where: { user_id: user1.uuid } });
      expect(foundRequest).to.not.be.null;
    });
    it('should create user verification request (with applications)', async () => {
      const restrictedApp = await Application.create(testAppData({ name: 'RestrictedApp', default_access: 'none' }));
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        user_type: 'instructor',
        verify_status: 'not_attempted',
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/verification-request`)
        .send({ bio_url: 'https://libretexts.org', applications: [restrictedApp.get('id')] })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(201);

      const foundRequest = await VerificationRequest.findOne({
        where: { user_id: user1.uuid },
        include: [{
          model: AccessRequest,
          include: [{ model: Application }],
        }],
      });
      expect(foundRequest).to.not.be.null;
      const reqApps = foundRequest?.get('access_request')?.get('applications');
      expect(reqApps).to.have.lengthOf(1);
      expect(reqApps?.map((a) => a.get('id'))).to.have.deep.members([restrictedApp.get('id')]);
      await foundRequest?.destroy();
      await restrictedApp.destroy();
    });
  });

  describe('READ', () => {
    it('should retrieve user', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });

      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(_.pick(response.body?.data, ['uuid', 'email'])).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
      });
    });
    it('should retrieve user (with organization)', async () => {
      const orgSystem1 = await OrganizationSystem.create({ name: 'LibreTextsMain', logo: '' });
      const org1 = await Organization.create({ name: 'LibreTexts', system_id: orgSystem1.id });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id });

      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(_.pick(response.body?.data, ['uuid', 'email', 'organizations'])).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
        organizations: [{
          id: org1.id,
          name: 'LibreTexts',
          logo: null,
          system: {
            id: orgSystem1.id,
            name: 'LibreTextsMain',
            logo: '',
          },
          user_organization: { admin_role: null },
        }],
      });

      await org1.destroy();
      await orgSystem1.destroy();
    });
    it('should retrieve user (with multiple organizations)', async () => {
      const orgSystem1 = await OrganizationSystem.create({ name: 'LibreTextsMain', logo: '' });
      const org1 = await Organization.create({ name: 'LibreTexts', system_id: orgSystem1.id });
      const org2 = await Organization.create({ name: 'LibreTexts+1' });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      await UserOrganization.bulkCreate([
        { user_id: user1.uuid, organization_id: org1.id },
        { user_id: user1.uuid, organization_id: org2.id },
      ]);

      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(_.pick(response.body?.data, ['uuid', 'email', 'organizations'])).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
        organizations: [
          {
            id: org1.id,
            name: 'LibreTexts',
            logo: null,
            system: {
              id: orgSystem1.id,
              name: 'LibreTextsMain',
              logo: '',
            },
            user_organization: { admin_role: null },
          },
          {
            id: org2.id,
            name: 'LibreTexts+1',
            logo: null,
            system: null,
            user_organization: { admin_role: null },
          },
        ],
      });

      await org1.destroy();
      await org2.destroy();
      await orgSystem1.destroy();
    });
    it('should not return user if not self', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const user2 = await User.create({
        uuid: uuidv4(),
        email: 'info+1@libretexts.org',
        disabled: false,
        expired: false,
      });

      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}`)
        .set('Cookie', await createSessionCookiesForTest(user2.uuid));

      expect(response.status).to.equal(403);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '403',
        code: 'forbidden',
      });
    });

    describe('retrieve all users', async () => {
      let orgSystem1: OrganizationSystem;
      let org1: Organization;
      let org2: Organization;
      let user1: User;
      let user2: User;
      let user3: User;

      const includeFieldsList = ['uuid', 'email', 'first_name', 'last_name', 'student_id'];

      beforeEach(async () => {
        orgSystem1 = await OrganizationSystem.create({ name: 'TestSystem1', logo: '' });
        [org1, org2] = await Organization.bulkCreate([
          { name: 'Test1', system_id: orgSystem1.id },
          { name: 'Test2' },
        ]);
        [user1, user2, user3] = await User.bulkCreate([
          {
            uuid: uuidv4(),
            email: 'info@libretexts.org',
            first_name: 'Alice',
            last_name: 'Johnson',
            student_id: 'A12345',
          }, {
            uuid: uuidv4(),
            email: 'info+1@libretexts.org',
            first_name: 'Bob',
            last_name: 'Smith',
            student_id: 'Z1Y2X3W4',
          }, {
            uuid: uuidv4(),
            email: 'info+2@libretexts.org',
            first_name: 'Carol',
            last_name: 'Williams',
          },
        ]);
        await UserOrganization.bulkCreate([
          { user_id: user1.uuid, organization_id: org1.id },
          { user_id: user2.uuid, organization_id: org2.id },
        ]);
      });

      it('should retrieve all users', async () => {
        const response = await request(server)
          .get('/api/v1/users')
          .auth(mainAPIUserUsername, mainAPIUserPassword);
        
        expect(response.status).to.equal(200);
        expect(response.body?.meta).to.exist;
        expect(response.body?.data).to.have.length(3);
        const users = await response.body.data.map((u) => _.pick(u, [...includeFieldsList, 'organizations']));
        expect(users).to.have.deep.members([
          {
            uuid: user1.uuid,
            email: user1.email,
            first_name: user1.first_name,
            last_name: user1.last_name,
            student_id: user1.student_id,
            organizations: [{
              id: org1.id,
              name: 'Test1',
              logo: null,
              system_id: orgSystem1.id,
              user_organization: { admin_role: null },
            }],
          },
          {
            uuid: user2.uuid,
            email: user2.email,
            first_name: user2.first_name,
            last_name: user2.last_name,
            student_id: user2.student_id,
            organizations: [{
              id: org2.id,
              name: 'Test2',
              logo: null,
              system_id: null,
              user_organization: { admin_role: null },
            }],
          },
          {
            uuid: user3.uuid,
            email: user3.email,
            first_name: user3.first_name,
            last_name: user3.last_name,
            student_id: null,
            organizations: [],
          },
        ]);
      });
      it('should search users by uuid', async () => {
        const searchParams = new URLSearchParams({ query: user2.uuid });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);
        
        expect(response.status).to.equal(200);
        expect(response.body?.meta).to.exist;
        expect(response.body?.data).to.have.length(1);
        const users = await response.body.data.map((u) => _.pick(u, includeFieldsList));
        expect(users).to.have.deep.members([
          {
            uuid: user2.uuid,
            email: user2.email,
            first_name: user2.first_name,
            last_name: user2.last_name,
            student_id: user2.student_id,
          },
        ]);
      });
      it('should search users by first name', async () => {
        const searchParams = new URLSearchParams({ query: 'Alice' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);
        
        expect(response.status).to.equal(200);
        expect(response.body?.meta).to.exist;
        expect(response.body?.data).to.have.length(1);
        const users = await response.body.data.map((u) => _.pick(u, includeFieldsList));
        expect(users).to.have.deep.members([
          {
            uuid: user1.uuid,
            email: user1.email,
            first_name: user1.first_name,
            last_name: user1.last_name,
            student_id: user1.student_id,
          },
        ]);
      });
      it('should search users by last name', async () => {
        const searchParams = new URLSearchParams({ query: 'Smith' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);
        
        expect(response.status).to.equal(200);
        expect(response.body?.meta).to.exist;
        expect(response.body?.data).to.have.length(1);
        const users = await response.body.data.map((u) => _.pick(u, includeFieldsList));
        expect(users).to.have.deep.members([
          {
            uuid: user2.uuid,
            email: user2.email,
            first_name: user2.first_name,
            last_name: user2.last_name,
            student_id: user2.student_id,
          },
        ]);
      });
      it('should search users by email', async () => {
        const searchParams = new URLSearchParams({ query: '+2' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);
        
        expect(response.status).to.equal(200);
        expect(response.body?.meta).to.exist;
        expect(response.body?.data).to.have.length(1);
        const users = await response.body.data.map((u) => _.pick(u, includeFieldsList));
        expect(users).to.have.deep.members([
          {
            uuid: user3.uuid,
            email: user3.email,
            first_name: user3.first_name,
            last_name: user3.last_name,
            student_id: null,
          },
        ]);
      });
      it('should search users by partial uuid (prefix)', async () => {
        const searchParams = new URLSearchParams({ query: user2.uuid.slice(0, 8) });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.data).to.have.length(1);
        expect(response.body.data[0].uuid).to.equal(user2.uuid);
      });
      it('should search users by partial uuid (middle fragment)', async () => {
        const searchParams = new URLSearchParams({ query: user2.uuid.slice(10, 18) });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.data).to.have.length(1);
        expect(response.body.data[0].uuid).to.equal(user2.uuid);
      });
      it('should search users by full name in either order', async () => {
        for (const query of ['Alice Johnson', 'Johnson Alice']) {
          const searchParams = new URLSearchParams({ query });
          const response = await request(server)
            .get(`/api/v1/users?${searchParams.toString()}`)
            .auth(mainAPIUserUsername, mainAPIUserPassword);

          expect(response.status).to.equal(200);
          expect(response.body?.data).to.have.length(1);
          expect(response.body.data[0].uuid).to.equal(user1.uuid);
        }
      });
      it('should narrow results as search terms are added', async () => {
        const searchParams = new URLSearchParams({ query: 'Alice Smith' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.meta?.total).to.equal(0);
        expect(response.body?.data).to.have.length(0);
      });
      it('should match fragments from the middle of a name', async () => {
        const [user4, user5] = await User.bulkCreate([
          { uuid: uuidv4(), email: 'ann@example.com', first_name: 'Ann', last_name: 'Lee' },
          { uuid: uuidv4(), email: 'joann@example.com', first_name: 'Joann', last_name: 'Baker' },
        ]);
        const searchParams = new URLSearchParams({ query: 'ann' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.meta?.total).to.equal(2);
        expect(response.body.data.map((u) => u.uuid)).to.have.members([user4.uuid, user5.uuid]);
      });
      it('should enforce every term, including terms too short for word matching', async () => {
        const searchParams = new URLSearchParams({ query: 'Alice Sm' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.meta?.total).to.equal(0);
        expect(response.body?.data).to.have.length(0);
      });
      it('should search users by email domain', async () => {
        const searchParams = new URLSearchParams({ query: 'libretexts' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.meta?.total).to.equal(3);
        expect(response.body?.data).to.have.length(3);
      });
      it('should rank email matches above name matches', async () => {
        const user4 = await User.create({
          uuid: uuidv4(),
          email: 'johnson@example.com',
          first_name: 'Dave',
          last_name: 'Miller',
        });
        const searchParams = new URLSearchParams({ query: 'Johnson' });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.data.map((u) => u.uuid)).to.have.ordered.members([user4.uuid, user1.uuid]);
      });
      it('should rank an exact email match first', async () => {
        const searchParams = new URLSearchParams({ query: user2.email });
        const response = await request(server)
          .get(`/api/v1/users?${searchParams.toString()}`)
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body.data[0].uuid).to.equal(user2.uuid);
      });
      it('should sort across the whole result set, not within a page', async () => {
        const pageOne = await request(server)
          .get('/api/v1/users?limit=2&offset=0&sort=last_name&order=asc')
          .auth(mainAPIUserUsername, mainAPIUserPassword);
        const pageTwo = await request(server)
          .get('/api/v1/users?limit=2&offset=2&sort=last_name&order=asc')
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(pageOne.status).to.equal(200);
        expect(pageTwo.status).to.equal(200);
        expect(pageOne.body?.meta?.total).to.equal(3);
        expect(pageTwo.body?.meta?.total).to.equal(3);

        const lastNames = [
          ...pageOne.body.data.map((u) => u.last_name),
          ...pageTwo.body.data.map((u) => u.last_name),
        ];
        expect(lastNames).to.have.ordered.members(['Johnson', 'Smith', 'Williams']);
      });
      it('should reverse the result set when order is flipped', async () => {
        const ascending = await request(server)
          .get('/api/v1/users?sort=email&order=asc')
          .auth(mainAPIUserUsername, mainAPIUserPassword);
        const descending = await request(server)
          .get('/api/v1/users?sort=email&order=desc')
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(ascending.status).to.equal(200);
        expect(descending.status).to.equal(200);
        const ascendingEmails = ascending.body.data.map((u) => u.email);
        expect(ascendingEmails).to.have.length(3);
        expect(descending.body.data.map((u) => u.email)).to.have.ordered.members([...ascendingEmails].reverse());
      });
      it('should not inflate the total for users in multiple organizations', async () => {
        await UserOrganization.create({ user_id: user1.uuid, organization_id: org2.id });

        const response = await request(server)
          .get('/api/v1/users')
          .auth(mainAPIUserUsername, mainAPIUserPassword);

        expect(response.status).to.equal(200);
        expect(response.body?.meta?.total).to.equal(3);
        expect(response.body?.data).to.have.length(3);
        const returned = response.body.data.find((u) => u.uuid === user1.uuid);
        expect(returned.organizations).to.have.length(2);
      });
    });
    it('should retrieve all user applications', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const [userApp1, userApp2] = await UserApplication.bulkCreate([
        { user_id: user1.uuid, application_id: application1.id },
        { user_id: user1.uuid, application_id: application2.id },
      ]);

      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}/applications`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(response.body?.data?.applications).to.be.an('array').with.length(2);
      const apps = response.body?.data?.applications?.map((a) => _.omit(a, ['created_at', 'updated_at']));
      apps.forEach((a) => expect(a?.id).to.be.a('number'));
      expect(apps.map((a) => _.omit(a, ['id']))).to.have.deep.members([
        testAppData(),
        testAppData({ name: 'AppTwo', app_type: 'library' }),
      ]);

      await Promise.all([userApp1.destroy(), userApp2.destroy()]);
    });
    it('should filter user applications by type', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const [userApp1, userApp2] = await UserApplication.bulkCreate([
        { user_id: user1.uuid, application_id: application1.id },
        { user_id: user1.uuid, application_id: application2.id },
      ]);

      const params = new URLSearchParams({ type: 'library' });
      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}/applications?${params.toString()}`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(response.body?.data?.applications).to.be.an('array').with.length(1);
      const apps = response.body?.data?.applications?.map((a) => _.omit(a, ['created_at', 'updated_at']));
      apps.forEach((a) => expect(a?.id).to.be.a('number'));
      expect(apps.map((a) => _.omit(a, ['id']))).to.have.deep.members([
        testAppData({ name: 'AppTwo', app_type: 'library' }),
      ]);

      await Promise.all([userApp1.destroy(), userApp2.destroy()]);
    });
    it('should not show hidden user applications', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const hiddenApp = await Application.create(
        testAppData({ name: 'AppThree', hide_from_user_apps_api: true }),
      );
      const userApp1 = await UserApplication.create({
        user_id: user1.uuid,
        application_id: hiddenApp.id,
      });

      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}/applications`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(response.body?.data?.applications).to.be.an('array').with.length(0);

      await userApp1.destroy();
      await hiddenApp.destroy();
    });
    it('should retrieve all user organizations', async () => {
      const org1 = await Organization.create({ name: 'LibreTexts' });
      const org2 = await Organization.create({ name: 'LibreTexts+1' });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      await UserOrganization.bulkCreate([
        { user_id: user1.uuid, organization_id: org1.id },
        { user_id: user1.uuid, organization_id: org2.id },
      ]);

      const response = await request(server)
        .get(`/api/v1/users/${user1.uuid}/organizations`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(response.body?.data?.organizations).to.be.an('array').with.length(2);
      const organizations = response.body?.data?.organizations?.map((o) => _.pick(o, ['id', 'name']));
      expect(organizations).to.have.deep.members([
        { id: org1.id, name: 'LibreTexts' },
        { id: org2.id, name: 'LibreTexts+1' },
      ]);

      await org1.destroy();
      await org2.destroy();
    });
    it('should resolve CAS principal attributes (using email)', async () => {
      const orgSystem1 = await OrganizationSystem.create({ name: 'LibreTextsMain', logo: '' });
      const org1 = await Organization.create({ name: 'LibreTexts', system_id: orgSystem1.id });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        first_name: 'Info',
        last_name: 'LibreTexts',
        disabled: false,
        expired: false,
        user_type: 'instructor',
        verify_status: 'not_attempted',
      });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id });

      const response = await request(server)
        .get('/api/v1/users/principal-attributes')
        .query({ username: user1.email })
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
        first_name: 'Info',
        last_name: 'LibreTexts',
        organizations: [{
          id: org1.id,
          name: 'LibreTexts',
          logo: null,
          system: {
            id: orgSystem1.id,
            name: 'LibreTextsMain',
            logo: '',
          },
        }],
        user_type: 'instructor',
        bio_url: '',
        verify_status: 'not_attempted',
        picture: DEFAULT_AVATAR,
        academy_online: 0,
        lang: 'en-US',
        time_zone: 'America/Los_Angeles',
        policy_status: ['privacy_policy:current', 'terms_of_service:current'],
      });
      await org1.destroy();
      await orgSystem1.destroy();
    });
    it('should resolve CAS principal attributes (using UUID)', async () => {
      const orgSystem1 = await OrganizationSystem.create({ name: 'LibreTextsMain', logo: '' });
      const org1 = await Organization.create({ name: 'LibreTexts', system_id: orgSystem1.id });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        first_name: 'Info',
        last_name: 'LibreTexts',
        disabled: false,
        expired: false,
        user_type: 'instructor',
        verify_status: 'not_attempted',
      });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id });

      const response = await request(server)
        .get('/api/v1/users/principal-attributes')
        .query({ username: user1.uuid })
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
        first_name: 'Info',
        last_name: 'LibreTexts',
        organizations: [{
          id: org1.id,
          name: 'LibreTexts',
          logo: null,
          system: {
            id: orgSystem1.id,
            name: 'LibreTextsMain',
            logo: '',
          },
        }],
        user_type: 'instructor',
        bio_url: '',
        verify_status: 'not_attempted',
        picture: DEFAULT_AVATAR,
        academy_online: 0,
        lang: 'en-US',
        time_zone: 'America/Los_Angeles',
        policy_status: ['privacy_policy:current', 'terms_of_service:current'],
      });
      await org1.destroy();
      await orgSystem1.destroy();
    });
    it('should resolve CAS principal attributes when the username differs only by case', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        first_name: 'Info',
        last_name: 'LibreTexts',
        disabled: false,
        expired: false,
        user_type: 'instructor',
        verify_status: 'not_attempted',
      });

      const response = await request(server)
        .get('/api/v1/users/principal-attributes')
        .query({ username: '  Info@LibreTexts.ORG ' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(response.body.uuid).to.equal(user1.uuid);
      expect(response.body.email).to.equal('info@libretexts.org');
    });
    it('should return an empty attribute set for an unknown principal', async () => {
      const response = await request(server)
        .get('/api/v1/users/principal-attributes')
        .query({ username: 'unknown-idp-sub-123' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({});
    });
    it('should release a required policy_status', async () => {
      const day = 24 * 60 * 60 * 1000;
      const version = await publishTestVersion('privacy_policy', 'effective', new Date(Date.now() - 2 * day), new Date(Date.now() - day), true);
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'policy@libretexts.org',
        disabled: false,
        expired: false,
      });

      const response = await request(server)
        .get('/api/v1/users/principal-attributes')
        .query({ username: user1.uuid })
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(response.body.policy_status).to.deep.equal(['privacy_policy:required', 'terms_of_service:current']);
      await PolicyDocumentVersion.destroy({ where: { id: version.id } });
    });
  });

  describe('UPDATE', () => {
    it('should update user attributes', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const updateObj = {
        first_name: 'Info',
        last_name: 'LibreTexts',
        bio_url: 'https://libretexts.org',
        user_type: 'student',
      };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object').that.includes.all.keys([
        'uuid',
        'email',
        ...Object.keys(updateObj),
      ]);

      const updatedUser = await User.findOne({ where: { uuid: user1.uuid }});
      expect(updatedUser).to.exist;
      expect(_.pick(updatedUser?.get(), ['uuid', 'email', ...Object.keys(updateObj)])).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
        ...updateObj,
      });
    });
    it('should not allow update if not self', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const user2 = await User.create({
        uuid: uuidv4(),
        email: 'info+1@libretexts.org',
      });

      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send({ first_name: 'Info' })
        .set('Cookie', await createSessionCookiesForTest(user2.uuid));
      
      expect(response.status).to.equal(403);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '403',
        code: 'forbidden',
      });
    });
    it('should not allow user from external IdP to update reserved attributes', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        external_subject_id: 'test',
        email: 'info@libretexts.org',
        first_name: 'Initial',
        last_name: 'Name',
      });

      const updateObj = { first_name: 'Info', last_name: 'LibreTexts' };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object');
      expect(_.pick(response.body?.data, ['first_name', 'last_name'])).to.deep.equal({
        first_name: 'Initial',
        last_name: 'Name',
      });
    });
    it('should not allow user to disable user', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        first_name: 'Initial',
        last_name: 'Name',
        disabled: false,
      });

      const updateObj = { disabled: true };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object');
      expect(response.body.data.disabled).to.be.false;
    });
    it('should allow API User to update user attributes', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const updateObj = { first_name: 'Info', last_name: 'LibreTexts' };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      
      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object').that.includes.all.keys([
        'uuid',
        'email',
        ...Object.keys(updateObj),
      ]);
    });
    it('should allow API User to disable user', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
      });

      const updateObj = { disabled: true };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      
      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object');
      expect(response.body.data.disabled).to.be.true;
    });
    it('should allow API User to set verification status', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        verify_status: 'not_attempted',
      });

      const updateObj = { verify_status: 'verified' };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      
      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object');
      expect(response.body.data.verify_status).to.equal('verified');
    });
    it('should prevent API User to update if permission not granted', async () => {
      const apiUser2 = await APIUser.create({
        username: 'apiuser2',
        password: mainAPIUserHashedPassword,
      });
      await APIUserPermissionConfig.create({ api_user_id: apiUser2.id, users_read: true });

      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send({ first_name: 'Info' })
        .auth(apiUser2.get('username'), mainAPIUserPassword);
      
      expect(response.status).to.equal(403);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '403',
        code: 'forbidden',
      });
      await apiUser2.destroy();
    });
    it('should update user email with valid code', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const emailVerify1 = await new EmailVerificationController().createVerification(
        user1.uuid,
        'info+new@libretexts.org',
      );

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/verify-email-change`)
        .send({ code: emailVerify1, email: 'info+new@libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(200);
      const updatedUser = await User.findOne({ where: { uuid: user1.uuid }});
      expect(updatedUser?.get('email')).to.equal('info+new@libretexts.org');
    });
    it('should not allow user email update with expired code', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const emailVerify1 = await EmailVerification.create({
        user_id: user1.uuid,
        email: 'info@libretexts.org',
        code: 123456,
        expires_at: new Date(),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/verify-email-change`)
        .send({ code: 123456, email: 'info+new@libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(400);
      const error1 = response.body?.errors[0];
      expect(error1).to.exist;
      expect(_.pick(error1, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
      await emailVerify1.destroy();
    });
    it('should not allow user email update to existing address (race verifications)', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      await User.create({
        uuid: uuidv4(),
        email: 'info2@libretexts.org',
        disabled: false,
        expired: false,
      });
      const emailVerify1 = await new EmailVerificationController().createVerification(user1.uuid, 'info2@libretexts.org');

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/verify-email-change`)
        .send({ code: emailVerify1, email: 'info2@libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(400);
      const error1 = response.body?.errors[0];
      expect(error1).to.exist;
      expect(_.pick(error1, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
    });
    it('should store a verified email change in canonical form', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      const emailVerify1 = await new EmailVerificationController().createVerification(
        user1.uuid,
        'Info+New@LibreTexts.ORG',
      );

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/verify-email-change`)
        .send({ code: emailVerify1, email: 'INFO+new@libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      const updatedUser = await User.findOne({ where: { uuid: user1.uuid } });
      expect(updatedUser?.get('email')).to.equal('info+new@libretexts.org');
    });
    it('should reject a direct email change that collides on case alone', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      await User.create({
        uuid: uuidv4(),
        email: 'taken@libretexts.org',
        disabled: false,
        expired: false,
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/email-change-direct`)
        .send({ email: 'Taken@LibreTexts.ORG' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(400);
      const unchanged = await User.findOne({ where: { uuid: user1.uuid } });
      expect(unchanged?.get('email')).to.equal('info@libretexts.org');
    });
    it('should store a direct email change in canonical form', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/email-change-direct`)
        .send({ email: '  Info.User@LibreTexts.ORG ' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(response.body?.data?.email).to.equal('info.user@libretexts.org');
      const updatedUser = await User.findOne({ where: { uuid: user1.uuid } });
      expect(updatedUser?.get('email')).to.equal('info.user@libretexts.org');
    });
    it('should add user to existing organization', async () => {
      const org1 = await Organization.create({ name: 'LibreTexts' });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const emitSpy = sinon.spy(EventSubscriberEmitter, 'emit');
      const updateObj = { organization_id: org1.id };
      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      emitSpy.restore();
      expect(response.status).to.equal(200);
      expect(emitSpy.calledWith('user:updated', sinon.match({ uuid: user1.uuid }))).to.be.true;

      const orgMembership = await UserOrganization.findOne({
        where: {
          [Op.and]: [
            { user_id: user1.uuid },
            { organization_id: org1.id },
          ],
        },
      });
      expect(orgMembership).to.exist;

      await org1.destroy();
    });
    it('should include organizations with admin_role in user event payloads', async () => {
      const orgSystem1 = await OrganizationSystem.create({ name: 'LibreTextsMain', logo: '' });
      const org1 = await Organization.create({ name: 'LibreTexts', system_id: orgSystem1.id });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id, admin_role: 'org_admin' });

      const payload = await withUserOrganizations(user1.get({ plain: true }));
      expect(payload).to.not.have.property('password');
      expect(payload.organizations).to.deep.equal([{
        id: org1.id,
        name: 'LibreTexts',
        logo: null,
        system: { id: orgSystem1.id, name: 'LibreTextsMain', logo: '' },
        user_organization: { admin_role: 'org_admin' },
      }]);

      await org1.destroy();
      await orgSystem1.destroy();
    });
    it('should add user to default organization', async () => {
      const org1 = await Organization.create({ name: 'LibreTexts', is_default: true });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const updateObj = { use_default_organization: true };
      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(200);

      const orgMembership = await UserOrganization.findOne({
        where: {
          [Op.and]: [
            { user_id: user1.uuid },
            { organization_id: org1.id },
          ],
        },
      });
      expect(orgMembership).to.exist;

      await org1.destroy();
    });
    it('should remove user from organization', async () => {
      const org1 = await Organization.create({ name: 'LibreTexts' });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        disabled: false,
        expired: false,
      });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id });

      const emitSpy = sinon.spy(EventSubscriberEmitter, 'emit');
      const response = await request(server)
        .delete(`/api/v1/users/${user1.uuid}/organizations/${org1.id}`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      emitSpy.restore();

      expect(response.status).to.equal(200);
      expect(emitSpy.calledWith('user:updated', sinon.match({ uuid: user1.uuid }))).to.be.true;
      const orgMembership = await UserOrganization.findOne({
        where: {
          [Op.and]: [
            { user_id: user1.uuid },
            { organization_id: org1.id },
          ],
        },
      });
      expect(orgMembership).to.not.exist;

      await org1.destroy();
    });
    it('should emit admin role event when removing an admin from organization', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const org1 = await Organization.create({ name: 'LibreTexts' });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id, admin_role: 'org_admin' });

      const emitStub = sinon.stub(EventSubscriberEmitter, 'emit');
      const response = await request(server)
        .delete(`/api/v1/users/${user1.uuid}/organizations/${org1.id}`)
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      emitStub.restore();
      expect(response.status).to.equal(200);
      expect(emitStub.calledOnceWithExactly('user_organization:admin_role_updated', {
        user_id: user1.uuid,
        organization_id: org1.id,
        admin_role: null,
      })).to.be.true;

      await org1.destroy();
    });
    it('should give user admin role in organization', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const org1 = await Organization.create({ name: 'LibreTexts' });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations/${org1.id}/admin-role`)
        .send({ admin_role: 'org_admin' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      expect(response.status).to.equal(200);

      const orgMembership = await UserOrganization.findOne({ where: { user_id: user1.uuid } });
      expect(orgMembership?.admin_role).to.equal('org_admin');

      await org1.destroy();
    });
    it('should give user admin role in organization (not yet a member)', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const org1 = await Organization.create({ name: 'LibreTexts' });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations/${org1.id}/admin-role`)
        .send({ admin_role: 'org_sys_admin' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      expect(response.status).to.equal(200);

      const orgMembership = await UserOrganization.findOne({ where: { user_id: user1.uuid } });
      expect(orgMembership?.admin_role).to.equal('org_sys_admin');

      await org1.destroy();
    });
    it('should change user admin role in organization', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const org1 = await Organization.create({ name: 'LibreTexts' });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id, admin_role: 'org_admin' });

      const emitStub = sinon.stub(EventSubscriberEmitter, 'emit');
      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations/${org1.id}/admin-role`)
        .send({ admin_role: 'org_sys_admin' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      emitStub.restore();
      expect(response.status).to.equal(200);
      expect(emitStub.calledOnceWithExactly('user_organization:admin_role_updated', {
        user_id: user1.uuid,
        organization_id: org1.id,
        admin_role: 'org_sys_admin',
      })).to.be.true;

      const orgMembership = await UserOrganization.findOne({ where: { user_id: user1.uuid } });
      expect(orgMembership?.admin_role).to.equal('org_sys_admin');

      await org1.destroy();
    });
    it('should not emit admin role event when role is unchanged', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const org1 = await Organization.create({ name: 'LibreTexts' });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id, admin_role: 'org_admin' });

      const emitStub = sinon.stub(EventSubscriberEmitter, 'emit');
      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations/${org1.id}/admin-role`)
        .send({ admin_role: 'org_admin' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      emitStub.restore();
      expect(response.status).to.equal(200);
      expect(emitStub.called).to.be.false;

      await org1.destroy();
    });
    it('should not give reserved admin role in organization', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const org1 = await Organization.create({ name: 'LibreTexts' });

      const response1 = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations/${org1.id}/admin-role`)
        .send({ admin_role: 'super_admin' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      expect(response1.status).to.equal(400);
      const error1 = response1.body?.errors[0];
      expect(error1).to.exist;
      expect(_.pick(error1, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });

      const response2 = await request(server)
        .post(`/api/v1/users/${user1.uuid}/organizations/${org1.id}/admin-role`)
        .send({ admin_role: 'super_admin' })
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      expect(response2.status).to.equal(400);
      const error2 = response2.body?.errors[0];
      expect(error2).to.exist;
      expect(_.pick(error2, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });

      await org1.destroy();
    });
    it('should allow user to update verification request in open state', async () => {
      const updateURL = 'https://one.libretexts.org';
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        user_type: 'instructor',
      });
      await VerificationRequest.create({
        user_id: user1.uuid,
        status: 'open',
        bio_url: 'https://libretexts.org',
      });

      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}/verification-request`)
        .send({ bio_url: updateURL })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(200);

      const updatedReq = await VerificationRequest.findOne({ where: { user_id: user1.uuid } });
      expect(updatedReq).to.not.be.null;
      expect(updatedReq?.get('bio_url')).to.equal(updateURL);
    });
    it('should allow user to update verification request in needs_change state', async () => {
      const updateURL = 'https://one.libretexts.org';
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        user_type: 'instructor',
      });
      await VerificationRequest.create({
        user_id: user1.uuid,
        status: 'needs_change',
        bio_url: 'https://libretexts.org',
      });

      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}/verification-request`)
        .send({ bio_url: updateURL })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(200);

      const updatedReq = await VerificationRequest.findOne({ where: { user_id: user1.uuid } });
      expect(updatedReq).to.not.be.null;
      expect(updatedReq?.get('bio_url')).to.equal(updateURL);
    });
    it('should not allow user to update verification request in denied state', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        user_type: 'instructor',
      });
      await VerificationRequest.create({
        user_id: user1.uuid,
        status: 'denied',
        bio_url: 'https://libretexts.org',
      });

      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}/verification-request`)
        .send({ bio_url: 'https://one.libretexts.org' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(400);
      const error1 = response.body?.errors[0];
      expect(error1).to.exist;
      expect(_.pick(error1, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
    });
    it('should allow user to update password', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change`)
        .send({
          old_password: 'ThisIsASuperStrongPassword!',
          new_password: 'ThisIsANewSuperStrongPassword!',
        })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
    });
    it('should prevent password update when current is incorrect', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change`)
        .send({
          old_password: 'helloworld!',
          new_password: 'ThisIsANewSuperStrongPassword!',
        })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(401);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '401',
        code: 'unauthorized',
      });
    });
    it('should prevent password update when user is from an external IdP', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change`)
        .send({
          old_password: 'helloworld!',
          new_password: 'ThisIsANewSuperStrongPassword!',
        })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(400);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
    });
    it('should allow API User with user_passwords:write to reset a password', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });
      const originalChangedAt = user1.last_password_change;

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(response.body?.data?.sessions_invalidated).to.be.true;

      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(updated?.password).to.be.a('string');
      expect(await bcrypt.compare('ThisIsANewSuperStrongPassword!', updated!.password!)).to.be.true;
      expect(updated?.last_password_change).to.not.equal(originalChangedAt);
    });
    it('should destroy the target user active sessions on password reset', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });
      await createSessionCookiesForTest(user1.uuid);
      expect(await Session.count({ where: { user_id: user1.uuid } })).to.be.greaterThan(0);

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(await Session.count({ where: { user_id: user1.uuid } })).to.equal(0);
    });
    it('should revoke outstanding password reset tokens on password reset', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });
      const user2 = await User.create({
        uuid: uuidv4(),
        email: 'info2@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });
      const expires_at = Math.floor((new Date().getTime() + (60 * 60 * 1000)) / 1000);
      await ResetPasswordToken.create({ token: 'a'.repeat(64), uuid: user1.uuid, expires_at });
      await ResetPasswordToken.create({ token: 'b'.repeat(64), uuid: user1.uuid, expires_at });
      await ResetPasswordToken.create({ token: 'c'.repeat(64), uuid: user2.uuid, expires_at });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(200);
      expect(await ResetPasswordToken.count({ where: { uuid: user1.uuid } })).to.equal(0);
      // Other users' tokens must be untouched.
      expect(await ResetPasswordToken.count({ where: { uuid: user2.uuid } })).to.equal(1);
    });
    it('should not allow a revoked reset token to overwrite an admin-set password', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });
      const token = 'd'.repeat(64);
      await ResetPasswordToken.create({
        token,
        uuid: user1.uuid,
        expires_at: Math.floor((new Date().getTime() + (60 * 60 * 1000)) / 1000),
      });

      const resetRes = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);
      expect(resetRes.status).to.equal(200);

      const replayRes = await request(server)
        .post('/api/v1/auth/passwordrecovery/complete')
        .send({ token, password: 'AttackerControlledPassword!99' });
      expect(replayRes.status).to.equal(400);

      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsANewSuperStrongPassword!', updated!.password!)).to.be.true;
      expect(await bcrypt.compare('AttackerControlledPassword!99', updated!.password!)).to.be.false;
    });
    it('should record an audit note attributed to the acting admin on password reset', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(200);
      const notes = await UserNote.findAll({ where: { user_id: user1.uuid } });
      expect(notes).to.have.length(1);
      expect(notes[0].created_by_id).to.equal(admin.uuid);
      expect(notes[0].content).to.contain('administrator');
    });
    it('should not allow API User without user_passwords:write to reset a password', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(mainAPIUserUsername, mainAPIUserPassword);

      expect(response.status).to.equal(403);
      const error = response.body?.errors[0];
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '403',
        code: 'forbidden',
      });
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should not allow a logged-in user to reset their own password directly', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', user1.uuid)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(403);
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should not allow a password reset for a developer account', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
        is_developer: true,
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(403);
      const error = response.body?.errors[0];
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '403',
        code: 'forbidden',
      });
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should not allow a password reset for an external IdP user', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
        external_idp: 'google',
        external_subject_id: 'google-subject-1',
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(400);
      const error = response.body?.errors[0];
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should reject a weak password on direct reset', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'password123' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(400);
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should reject a direct reset with no new_password', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({})
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(400);
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should reject a direct reset with no X-User-ID header', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(400);
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should reject a direct reset with an unknown X-User-ID', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        password: await bcrypt.hash('ThisIsASuperStrongPassword!', 10),
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', uuidv4())
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(400);
      const updated = await User.unscoped().findOne({ where: { uuid: user1.uuid } });
      expect(await bcrypt.compare('ThisIsASuperStrongPassword!', updated!.password!)).to.be.true;
    });
    it('should return not found for a direct reset on an unknown user', async () => {
      const admin = await User.create({
        uuid: uuidv4(),
        email: 'admin@libretexts.org',
      });

      const response = await request(server)
        .post(`/api/v1/users/${uuidv4()}/password-change-direct`)
        .send({ new_password: 'ThisIsANewSuperStrongPassword!' })
        .set('X-User-ID', admin.uuid)
        .auth(passwordResetAPIUserUsername, passwordResetAPIUserPassword);

      expect(response.status).to.equal(404);
      const error = response.body?.errors[0];
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '404',
        code: 'not_found',
      });
    });
    it('should prevent updating verification status by user', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        verify_status: 'not_attempted',
      });

      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send({ verify_status: 'verified' })
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(response.status).to.equal(200);
      expect(response.body?.data?.verify_status).to.equal('not_attempted');
    });
    it('should update user avatar', async () => {
      const s3Mock = mockClient(S3Client).on(PutObjectCommand).resolves({
        $metadata: { httpStatusCode: 200 },
      });

      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const response = await request(server)
        .post(`/api/v1/users/${user1.uuid}/avatar`)
        .attach('avatarFile', path.resolve(__dirname, 'test-avatar.png'))
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      
      expect(s3Mock.calls()).to.be.length(1);
      expect(response.status).to.equal(200);
      const updatedUser = await User.findOne({ where: { uuid: user1.uuid } });
      expect(updatedUser?.avatar).to.exist;
      expect(updatedUser?.avatar_source).to.equal('upload');
      s3Mock.restore();
    });
    it('should reset an uploaded avatar to default and delete the stored image', async () => {
      const s3Mock = mockClient(S3Client).on(DeleteObjectCommand).resolves({});
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        avatar: `https://${process.env.AWS_AVATARS_DOMAIN}/avatars/test.png?v=1`,
        avatar_source: 'upload',
      });

      const response = await request(server)
        .delete(`/api/v1/users/${user1.uuid}/avatar`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(s3Mock.commandCalls(DeleteObjectCommand)[0]?.args[0].input.Key).to.equal('avatars/test.png');
      await user1.reload();
      expect(user1.avatar).to.equal(DEFAULT_AVATAR);
      expect(user1.avatar_source).to.equal('default');
      s3Mock.restore();
    });
    it('should reset an IdP user avatar back to the IdP source', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
        external_subject_id: 'ms-subject-1',
        external_idp: 'MicrosoftActiveDirectory',
        avatar_source: 'upload',
      });

      const response = await request(server)
        .delete(`/api/v1/users/${user1.uuid}/avatar`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      await user1.reload();
      expect(user1.avatar_source).to.equal('idp');
    });
    describe('syncIdPAvatar', () => {
      const testImage = () => fs.readFileSync(path.resolve(__dirname, 'test-avatar.png'));
      afterEach(() => sinon.restore());

      it('should not touch an uploaded avatar', async () => {
        const getStub = sinon.stub(axios, 'get');
        const user1 = await User.create({ uuid: uuidv4(), email: 'info@libretexts.org', avatar: 'kept', avatar_source: 'upload' });
        await syncIdPAvatar(user1, 'MicrosoftActiveDirectory', undefined, 'token');
        expect(getStub.called).to.be.false;
        expect(user1.avatar).to.equal('kept');
      });
      it('should fetch the Microsoft Graph photo with the access token and store it', async () => {
        const s3Mock = mockClient(S3Client).on(PutObjectCommand).resolves({ $metadata: { httpStatusCode: 200 } });
        const getStub = sinon.stub(axios, 'get').resolves({ data: testImage() });
        const user1 = await User.create({ uuid: uuidv4(), email: 'info@libretexts.org', avatar_source: 'idp' });
        await syncIdPAvatar(user1, 'MicrosoftActiveDirectory', undefined, 'token');
        expect(getStub.firstCall.args[0]).to.equal('https://graph.microsoft.com/v1.0/me/photo/$value');
        expect(getStub.firstCall.args[1]?.headers).to.deep.equal({ Authorization: 'Bearer token' });
        expect(s3Mock.commandCalls(PutObjectCommand)).to.have.length(1);
        await user1.reload();
        expect(user1.avatar).to.match(new RegExp(`^https://${process.env.AWS_AVATARS_DOMAIN}/avatars/${user1.uuid}\\.png\\?v=\\d+$`));
        s3Mock.restore();
      });
      it('should unwrap the base64 token JSON CAS sends for Microsoft', async () => {
        const s3Mock = mockClient(S3Client).on(PutObjectCommand).resolves({ $metadata: { httpStatusCode: 200 } });
        const getStub = sinon.stub(axios, 'get').resolves({ data: testImage() });
        const user1 = await User.create({ uuid: uuidv4(), email: 'info@libretexts.org', avatar_source: 'idp' });
        const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2ln';
        const casValue = Buffer.from(JSON.stringify({
          access_token: jwt,
          scope: 'email openid profile User.Read',
          token_type: 'Bearer',
          expires_in: 3600,
        })).toString('base64');
        await syncIdPAvatar(user1, 'MicrosoftActiveDirectory', undefined, casValue);
        expect(getStub.firstCall.args[1]?.headers).to.deep.equal({ Authorization: `Bearer ${jwt}` });
        s3Mock.restore();
      });
      it('should request a 500px Google photo', async () => {
        const s3Mock = mockClient(S3Client).on(PutObjectCommand).resolves({ $metadata: { httpStatusCode: 200 } });
        const getStub = sinon.stub(axios, 'get').resolves({ data: testImage() });
        const user1 = await User.create({ uuid: uuidv4(), email: 'info@libretexts.org', avatar_source: 'idp' });
        await syncIdPAvatar(user1, 'GoogleWorkspace', 'https://lh3.googleusercontent.com/a/abc=s96-c', null);
        expect(getStub.firstCall.args[0]).to.equal('https://lh3.googleusercontent.com/a/abc=s500-c');
        s3Mock.restore();
      });
      it('should keep the current avatar when the IdP has no photo', async () => {
        sinon.stub(axios, 'get').rejects(new AxiosError('Not Found', '404', undefined, undefined, { status: 404 } as never));
        const user1 = await User.create({ uuid: uuidv4(), email: 'info@libretexts.org', avatar: 'kept', avatar_source: 'idp' });
        await syncIdPAvatar(user1, 'MicrosoftActiveDirectory', undefined, 'token');
        await user1.reload();
        expect(user1.avatar).to.equal('kept');
      });
    });
    it('should update user time zone', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const updateObj = { time_zone: 'America/New_York' };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object').that.includes.all.keys([
        'uuid',
        'email',
        ...Object.keys(updateObj),
      ]);

      const updatedUser = await User.findOne({ where: { uuid: user1.uuid }});
      expect(updatedUser).to.exist;
      expect(_.pick(updatedUser?.get(), ['uuid', 'email', ...Object.keys(updateObj)])).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
        ...updateObj,
      });
    });
    it('should reject invalid time zone', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const updateObj = { time_zone: 'America' };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(400);
      const error = response.body?.errors[0];
      expect(error).to.exist;
      expect(_.pick(error, ['status', 'code'])).to.deep.equal({
        status: '400',
        code: 'bad_request',
      });
    });
    it('should update student ID', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });

      const updateObj = { student_id: '123456789' };
      const response = await request(server)
        .patch(`/api/v1/users/${user1.uuid}`)
        .send(updateObj)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));

      expect(response.status).to.equal(200);
      expect(response.body?.data).to.be.an('object').that.includes.all.keys([
        'uuid',
        'email',
        ...Object.keys(updateObj),
      ]);

      const updatedUser = await User.findOne({ where: { uuid: user1.uuid }});
      expect(updatedUser).to.exist;
      expect(_.pick(updatedUser?.get(), ['uuid', 'email', ...Object.keys(updateObj)])).to.deep.equal({
        uuid: user1.uuid,
        email: user1.email,
        ...updateObj,
      });
    });
  });

  describe('DELETE', () => {
    it('should remove user application', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      await UserApplication.create({
        user_id: user1.uuid,
        application_id: application1.id,
      });

      const response = await request(server)
        .delete(`/api/v1/users/${user1.uuid}/applications/${application1.id}`)
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      expect(response.status).to.equal(200);

      const foundUserApp = await UserApplication.findOne({
        where: {
          user_id: user1.uuid,
          application_id: application1.id,
        },
      });
      expect(foundUserApp).to.not.exist;
    });
    it('should prevent user from removing user application', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      await UserApplication.create({
        user_id: user1.uuid,
        application_id: application1.id,
      });

      const response = await request(server)
        .delete(`/api/v1/users/${user1.uuid}/applications/${application1.id}`)
        .set('Cookie', await createSessionCookiesForTest(user1.uuid));
      expect(response.status).to.equal(403);

      const foundUserApp = await UserApplication.findOne({
        where: {
          user_id: user1.uuid,
          application_id: application1.id,
        },
      });
      expect(foundUserApp).to.exist;

      await foundUserApp?.destroy();
    });
    it('should remove user admin role in organization', async () => {
      const user1 = await User.create({
        uuid: uuidv4(),
        email: 'info@libretexts.org',
      });
      const org1 = await Organization.create({ name: 'LibreTexts' });
      await UserOrganization.create({ user_id: user1.uuid, organization_id: org1.id, admin_role: 'org_admin' });

      const emitStub = sinon.stub(EventSubscriberEmitter, 'emit');
      const response = await request(server)
        .delete(`/api/v1/users/${user1.uuid}/organizations/${org1.id}/admin-role`)
        .auth(mainAPIUserUsername, mainAPIUserPassword);
      emitStub.restore();
      expect(response.status).to.equal(200);
      expect(emitStub.calledOnceWithExactly('user_organization:admin_role_updated', {
        user_id: user1.uuid,
        organization_id: org1.id,
        admin_role: null,
      })).to.be.true;

      const orgMembership = await UserOrganization.findOne({ where: { user_id: user1.uuid } });
      expect(orgMembership?.admin_role).to.be.null;

      await org1.destroy();
    });
  });
});

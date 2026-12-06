import type { NextFunction, Request, Response } from 'express';
import { Op, Sequelize, Transaction, type ProjectionAlias, type WhereOptions } from 'sequelize';
import multer from 'multer';
import sharp from 'sharp';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import axios from 'axios';
import bcrypt from 'bcryptjs';
import errors from '../errors';
import { AccessRequestController } from './AccessRequestController';
import { EmailVerificationController } from './EmailVerificationController';
import { MailController } from './MailController';
import { VerificationRequestController } from './VerificationRequestController';
import { recordConsentChange } from '../services/marketingConsent';
import { getPolicyStatus } from '../services/policies';
import {
  Application,
  Language,
  Organization,
  OrganizationSystem,
  ResetPasswordToken,
  User,
  UserApplication,
  UserOrganization,
  VerificationRequest,
  Session,
  sequelize,
} from '../models';
import type {
  CreateUserApplicationBody,
  CreateUserEmailChangeRequestBody,
  CreateUserOrganizationBody,
  CreateUserVerificationRequestBody,
  GetAllUserApplicationsQuery,
  GetAllUsersQuery,
  ResolvePrincipalAttributesQuery,
  UpdateUserBody,
  UpdateUserEmailBody,
  UpdateUserOrganizationAdminRoleBody,
  UpdateUserPasswordBody,
  UpdateUserPasswordDirectBody,
  UpdateUserVerificationRequestBody,
  UserApplicationIDParams,
  UserOrganizationIDParams,
  UserUUIDParams,
  UserNoteIDParams,
  UserNotesQuery,
  UserNoteBody,
  DisableUserBody,
  UpdateUserAcademyOnlineBody,
  EmailChangeDirectRequestBody
} from '../types/users';
import { LibraryController } from './LibraryController';
import { AuthController } from './AuthController';
import { DeleteAccountRequest } from '@server/models/DeleteAccountRequest';
import { EventSubscriberEmitter } from '@server/events/EventSubscriberEmitter';
import { UserNote } from '../models/UserNote';
import type { MarketingConsentReason, MarketingConsentSource } from '@server/models/MarketingConsentEvent';
import { generateSecureRandomString, normalizeEmail } from '@server/helpers';
import type { ApplicationLaunchpadVisibility } from '@server/types/applications';

export const DEFAULT_AVATAR = 'https://cdn.libretexts.net/DefaultImages/avatar.png';
export const UUID_V4_REGEX = new RegExp(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/, 'i');
const AVATAR_MAX_BYTES = 5242880;

/**
 * CAS releases delegated access tokens as base64-encoded token JSON
 * (`{"access_token": "...", "scope": "...", ...}`). Returns the inner token,
 * or the input unchanged if it is not in that form.
 */
function unwrapAccessToken(token: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
    if (typeof parsed?.access_token === 'string') {
      return parsed.access_token;
    }
  } catch {
    // Not wrapped, use as-is
  }
  return token;
}

function getAvatarStorage() {
  const {
    AWS_AVATARS_DOMAIN: domain,
    AWS_AVATARS_ACCESS_KEY: accessKeyId,
    AWS_AVATARS_SECRET_KEY: secretAccessKey,
    AWS_AVATARS_BUCKET: bucket,
    AWS_AVATARS_REGION: region,
  } = process.env;
  if (!domain || !accessKeyId || !secretAccessKey || !bucket || !region) {
    throw new Error('Required environment variables for avatar storage are missing.');
  }
  return {
    domain,
    bucket,
    client: new S3Client({ credentials: { accessKeyId, secretAccessKey }, region }),
  };
}

/**
 * Normalizes an avatar image, stores it in S3, and returns its CDN URL.
 *
 * @param user - User the avatar belongs to.
 * @param image - Raw image bytes (rejected by sharp if not an image).
 * @returns The new avatar URL, with a cache-busting version.
 */
export async function storeAvatar(user: User, image: Buffer): Promise<string> {
  const { client, bucket, domain } = getAvatarStorage();
  const { data, info } = await sharp(image).resize({
    width: 500,
    height: 500,
  }).toBuffer({ resolveWithObject: true });

  const fileKey = `avatars/${user.uuid}.${info.format}`;
  const uploadRes = await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: fileKey,
    Body: data,
    ContentType: `image/${info.format}`,
  }));
  if (uploadRes.$metadata?.httpStatusCode !== 200) {
    throw new Error(`Avatar upload failed ${user.uuid}`);
  }

  // Timestamp instead of a counter so a reset never lets an old cached URL come back
  return `https://${domain}/${fileKey}?v=${Date.now()}`;
}

/**
 * Refreshes a User's avatar from their external IdP, only if they still use the IdP photo.
 * Failures are logged and leave the current avatar in place. Does not emit events.
 *
 * @param user - User who just signed in via the IdP.
 * @param clientName - CAS client name of the IdP.
 * @param picture - `picture` claim from the verified ID token (Google).
 * @param accessToken - IdP access token, used for Microsoft Graph.
 */
export async function syncIdPAvatar(
  user: User,
  clientName: string,
  picture?: string,
  accessToken?: string | null,
): Promise<void> {
  if (user.avatar_source !== 'idp') {
    return;
  }

  let photoURL: string | null = null;
  const headers: Record<string, string> = {};
  if (clientName === 'MicrosoftActiveDirectory' && accessToken) {
    // Microsoft ID tokens carry no picture claim, the photo is only available from Graph
    photoURL = 'https://graph.microsoft.com/v1.0/me/photo/$value';
    headers.Authorization = `Bearer ${unwrapAccessToken(accessToken)}`;
  } else if (clientName === 'GoogleWorkspace' && picture) {
    // Google serves 96px by default, ask for the size we normalize to
    photoURL = picture.replace(/=s\d+-c$/, '=s500-c');
  }
  if (!photoURL) {
    return;
  }

  try {
    const photoRes = await axios.get<ArrayBuffer>(photoURL, {
      headers,
      responseType: 'arraybuffer',
      timeout: 5000,
      maxContentLength: AVATAR_MAX_BYTES,
    });
    const avatar = await storeAvatar(user, Buffer.from(photoRes.data));
    await user.update({ avatar });
  } catch (err) {
    const response = axios.isAxiosError(err) ? err.response : undefined;
    if (response?.status === 404) {
      return; // IdP account has no photo
    }
    // Log only the message and response body, the axios error object holds the bearer token in its config
    console.warn({
      msg: 'Failed to sync avatar from external identity provider.',
      uuid: user.uuid,
      clientName,
      status: response?.status,
      error: err instanceof Error ? err.message : String(err),
      response: response?.data ? Buffer.from(response.data as ArrayBuffer).toString('utf8').slice(0, 500) : undefined,
    });
  }
}

/** Columns that may be used to sort the user list. Never interpolate raw input here. */
const USER_SORT_COLUMNS: Record<string, string> = {
  first_name: 'first_name',
  last_name: 'last_name',
  email: 'email',
  created_at: 'created_at',
  last_access: 'last_access',
};

/** Sorts that read most naturally newest/highest first. */
const DESC_BY_DEFAULT_SORTS = new Set(['relevance', 'created_at', 'last_access']);

/** Maximum number of whitespace-separated tokens honored in a user search. */
const MAX_SEARCH_TOKENS = 5;

/**
 * Escapes LIKE wildcards so user input cannot widen the pattern.
 *
 * @param value - Raw input.
 * @returns The input with backslash, percent, and underscore escaped.
 */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * Splits a search string into a bounded list of tokens.
 *
 * @param query - The trimmed search string.
 * @returns Whitespace-separated tokens.
 */
function tokenizeSearchQuery(query: string): string[] {
  return query.split(/\s+/).filter((token) => token.length > 0).slice(0, MAX_SEARCH_TOKENS);
}

/**
 * Builds the search predicate and relevance expression for a user search.
 * Tokens are AND-ed, so each additional word narrows the result set, and each token is
 * matched as a substring, so a fragment from the middle of a name, address, or UUID still
 * finds its user.
 *
 * @param query - The trimmed search string.
 * @returns The SQL match clause and relevance expression.
 */
function buildUserSearchCriteria(query: string): { match: string; relevance: string } {
  const tokens = tokenizeSearchQuery(query);
  const exact = sequelize.escape(query);
  const prefixOf = (value: string) => sequelize.escape(`${escapeLikePattern(value)}%`);
  const containsOf = (value: string) => sequelize.escape(`%${escapeLikePattern(value)}%`);
  // Addresses are stored in canonical form, so anything compared against `email` is
  // normalized first. Name and UUID matching keeps the raw input.
  const emailExact = sequelize.escape(normalizeEmail(query));
  const emailPrefixOf = (value: string) => prefixOf(normalizeEmail(value));
  const emailContainsOf = (value: string) => containsOf(normalizeEmail(value));
  const fullName = 'CONCAT(`User`.`first_name`, \' \', `User`.`last_name`)';

  const exactClause = `(\`User\`.\`email\` = ${emailExact} OR \`User\`.\`uuid\` = ${exact})`;

  const tokenClause = `(${tokens.map((token) => (
    `(\`User\`.\`email\` LIKE ${emailContainsOf(token)}`
    + ` OR \`User\`.\`first_name\` LIKE ${containsOf(token)}`
    + ` OR \`User\`.\`last_name\` LIKE ${containsOf(token)}`
    + ` OR \`User\`.\`uuid\` LIKE ${containsOf(token)})`
  )).join(' AND ')})`;

  const match = `(${exactClause} OR ${tokenClause})`;

  const bothNamesClause = tokens.length > 1
    ? ` OR (\`User\`.\`first_name\` LIKE ${prefixOf(tokens[0])} AND \`User\`.\`last_name\` LIKE ${prefixOf(tokens[tokens.length - 1])})`
      + ` OR (\`User\`.\`first_name\` LIKE ${prefixOf(tokens[tokens.length - 1])} AND \`User\`.\`last_name\` LIKE ${prefixOf(tokens[0])})`
    : '';

  const anyNamePrefixClause = tokens
    .map((token) => `\`User\`.\`first_name\` LIKE ${prefixOf(token)} OR \`User\`.\`last_name\` LIKE ${prefixOf(token)}`)
    .join(' OR ');

  const relevance = 'CASE'
    + ` WHEN ${exactClause} THEN 100`
    + ` WHEN \`User\`.\`email\` LIKE ${emailPrefixOf(query)} THEN 80`
    + ` WHEN ${fullName} LIKE ${prefixOf(query)}${bothNamesClause} THEN 70`
    + ` WHEN ${anyNamePrefixClause} THEN 50`
    // Everything left matched somewhere inside a field rather than at its start.
    + ' ELSE 25 END';

  return { match, relevance };
}

export class UserController {
  private avatarUploadStorage: multer.StorageEngine;

  constructor() {
    this.avatarUploadStorage = multer.memoryStorage();
  }

  public avatarUploadHandler(req: Request, res: Response, next: NextFunction) {
    const avatarUploadConfig = multer({
      storage: this.avatarUploadStorage,
      fileFilter: (_req, file, callback) => {
        const validFileTypes = ['image/jpeg', 'image/png', 'image/gif'];
        return callback(null, validFileTypes.includes(file.mimetype));
      },
      limits: {
        files: 1,
        fileSize: AVATAR_MAX_BYTES,
      },
    }).single('avatarFile');
    return avatarUploadConfig(req, res, (err) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          return errors.contentTooLarge(res);
        }
        return errors.badRequest(res);
      }
      return next();
    });
  }

  /**
   * Creates a new UserApplication, indicating the user has access to that application.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async createUserApplication(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { application_id } = req.body as CreateUserApplicationBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const foundApp = await Application.findOne({ where: { id: application_id } });
    if (!foundApp) {
      return errors.badRequest(res);
    }

    const result = await this.createUserApplicationInternal(
      foundUser.get('uuid'),
      foundApp.get('id'),
    );
    if (!result) {
      return errors.internalServerError(res);
    }

    return res.send({
      data: {
        uuid: foundUser.get('uuid'),
        application_id: foundApp.get('id'),
      },
    });
  }

  /**
   * Creates a new UserApplication record and handles provisions necessary auxiliary resources.
   */
  public async createUserApplicationInternal(uuid: string, application_id: number, transaction?: Transaction) {
    const foundUser = await User.findOne({ where: { uuid }, transaction });
    if (!foundUser) {
      return false;
    }

    const foundApp = await Application.findOne({ where: { id: application_id }, transaction });
    if (!foundApp) {
      return false;
    }

    // create or reactivate library user if necessary
    if (foundApp.get('app_type') === 'library') {
      const lib = LibraryController.getLibraryIdentifierFromAppURL(foundApp.get('main_url'));
      const libController = new LibraryController();
      try {
        const libUserID = await libController.createOrActivateLibraryUser(
          lib,
          {
            uuid,
            email: foundUser.get('email'),
            name: `${foundUser.get('first_name')} ${foundUser.get('last_name')}`,
          },
        );
        if (!libUserID) {
          throw new Error('Library user creation did not return a user ID!');
        }

        const libGroups = await libController.getLibraryGroups(lib);
        const basicUserGroup = libGroups.find((g) => g.name?.toLowerCase() === 'basicuser');
        if (basicUserGroup) {
          await libController.createLibraryGroupUser(lib, libUserID, basicUserGroup.id);
        }

        const authController = new AuthController();
        await authController.notifyConductorOfUserLibraryAccess(foundUser, lib);
      } catch (e) {
        console.error({
          msg: 'Library user creation failed!',
          lib,
          uuid,
          error: e,
        });
      }
    }

    await UserApplication.create({
      user_id: uuid,
      application_id,
    }, { transaction });

    return true;
  }

  /**
   * Directly updates a User's email address without verification or validation.
   * Intended for use by API actors with elevated permissions only.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async updateUserEmailDirect(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { email, remove_external_auth } = req.body as EmailChangeDirectRequestBody;

    // Ensure the new email is unique
    const existingUser = await User.findOne({ where: { email } });
    if (existingUser) {
      return errors.badRequest(res, 'Email already in use.');
    }

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    // Check for external identity provider
    if (foundUser.external_idp || foundUser.external_subject_id) {
      if (!remove_external_auth) {
        return errors.badRequest(res, 'User is linked to an external identity provider and remove_external_auth was not passed.');
      }

      // If removing external authentication, generate a random pass (user will need to reset their password to login)
      const randomPassHash = await this.generateHashedRandomPassword();
      if (!randomPassHash) {
        return errors.internalServerError(res, 'Failed to generate a random password for user during external authentication removal.');
      }

      foundUser.external_idp = null;
      foundUser.external_subject_id = null;
      foundUser.password = randomPassHash;
    }

    foundUser.email = email;
    const updated = await foundUser.save();
    EventSubscriberEmitter.emit('user:updated', updated.get({ plain: true }));

    return res.send({
      data: {
        central_identity_id: foundUser.uuid,
        email,
      },
      ...(remove_external_auth && { meta: { message: "External authentication removed. Password reset required." } })
    });
  }

  /**
   * Creates a new EmailVerification opportunity for a user to change their email address.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async createUserEmailChangeRequest(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { email } = req.body as CreateUserEmailChangeRequestBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const existingUser = await User.findOne({ where: { email } });
    if (existingUser) {
      return errors.badRequest(res);
    }

    const verificationController = new EmailVerificationController();
    const mailSender = new MailController();
    if (!mailSender.isReady()) {
      throw new Error('No mail sender available to issue email verification!');
    }

    const verifyCode = await verificationController.createVerification(uuid, email);
    const emailRes = await verificationController.sendEmailVerificationMessage(
      mailSender,
      email,
      verifyCode,
    );
    mailSender.destroy();
    if (!emailRes) {
      throw new Error('Unable to send email verification!');
    }

    return res.send({
      data: {
        uuid: foundUser.uuid,
        email,
      },
    });
  }

  /**
   * Associates a User with an Organization.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async createUserOrganization(req: Request, res: Response): Promise<Response> {
    const { uuid } = (req.params as unknown) as UserUUIDParams;
    const props = req.body as CreateUserOrganizationBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    let orgID: number;
    if (props.organization_id) {
      const foundOrg = await Organization.findOne({ where: { id: props.organization_id } });
      if (!foundOrg) {
        return errors.notFound(res);
      }
      orgID = foundOrg.id;
    } else if (props.use_default_organization) {
      const foundOrg = await Organization.findOne({ where: { is_default: true } });
      if (!foundOrg) {
        return errors.notFound(res);
      }
      orgID = foundOrg.id;
    } else {
      return errors.badRequest(res);
    }

    const foundUserOrg = await UserOrganization.findOne({
      where: {
        [Op.and]: [
          { user_id: uuid },
          { organization_id: orgID },
        ],
      },
    });
    if (!foundUserOrg) {
      await UserOrganization.create({
        user_id: uuid,
        organization_id: orgID,
      });
      EventSubscriberEmitter.emit('user:updated', foundUser.get({ plain: true }));
    }

    return res.send({
      data: {
        uuid: foundUser.get('uuid'),
        organization_id: orgID,
      },
    });
  }

  /**
   * Creates a new Verification Request, if the user is not yet verified.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API request.
   * @returns The fulfilled API response.
   */
  public async createUserVerificationRequest(req: Request, res: Response): Promise<Response> {
    const { uuid } = (req.params as unknown) as UserUUIDParams;
    const props = req.body as CreateUserVerificationRequestBody;

    const foundUser = await User.findByPk(uuid);
    if (!foundUser) {
      return errors.notFound(res);
    }
    if (foundUser.get('user_type') !== 'instructor') {
      return errors.badRequest(res);
    }
    const foundRequests = await VerificationRequest.findAll({ where: { user_id: req.userUUID } });

    // only one open request allowed at a time
    if (foundRequests.length > 0 && foundRequests.some((r) => r.get('status') === 'open')) {
      return errors.badRequest(res);
    }

    if (props.applications) {
      const allValid = await new AccessRequestController().validateRequestedApplications(props.applications);
      if (!allValid) {
        return errors.badRequest(res);
      }
    }

    let verificationRequest: VerificationRequest | null;
    try {
      verificationRequest = await new VerificationRequestController().createVerificationRequest(uuid, props)
    } catch (e) {
      if (e instanceof Error && e.message === 'bad_request') {
        return errors.badRequest(res);
      }
      verificationRequest = null;
    }

    if (!verificationRequest) {
      return errors.internalServerError(res);
    }

    await foundUser.update({ verify_status: 'pending' });

    return res.status(201).send({ data: verificationRequest.get() });
  }

  /**
   * Retrieves an active user from the database.
   *
   * @todo Improve result typing.
   * @param uuid - User identifier.
   * @param includeApps - Also resolve applications the user has access to.
   * @returns The located User, or null if not found.
   */
  public async getUserInternal(uuid: string, includeApps?: boolean): Promise<Record<string, string> | null> {
    const user = await User.findOne({ where: { uuid } });
    if (!user) {
      return null;
    }
    if (!includeApps) {
      return user.get();
    }
    const userApps = await this.getUserAppsAndLibrariesInternal(user.get('uuid'));
    return {
      ...user.get(),
      apps: userApps,
    };
  }

  /**
   * Retrieves applications that a user has explicit access to, libraries, and apps unsupported by LibreOne.
   * @param uuid - User identifier.
   * @returns Array of applications (POJOs).
   */
  public async getUserAppsAndLibrariesInternal(uuid: string, is_launchpad_context?: boolean): Promise<Application[]> {
    const user = await User.findOne({ where: { uuid } });
    const userApps = await Application.findAll({where: { hide_from_user_apps_api: false }});
    const allApps = await Application.findAll({ where: { hide_from_apps_api: false } });

    if (!user) {
      throw new Error('User not found');
    }

    const apps = Object.values([...userApps, ...allApps].reduce((acc, curr) => {
      const isLibrary = curr.get('app_type') === 'library';
      const isUnsupported = curr.get('supports_cas') === false;
      const isInUserApps = userApps.find((a) => a.get('id') === curr.get('id'));

      // Already added
      if (acc[curr.get('id')]) {
        return acc;
      }

      // Everyone gets libraries and unsupported apps
      if (isLibrary || isUnsupported) {
        acc[curr.get('id')] = curr.get();
        return acc;
      }

      // Apps with default access or user explicitly granted access
      if (curr.default_access === 'all' || isInUserApps) {
        acc[curr.get('id')] = curr.get();
        return acc;
      }

      return acc;
    }, {} as Record<number, Application>));

    // If in the context of the Launchpad, run through visibility filtering
    if (is_launchpad_context) {
      const visibilityRights = this.determineLaunchpadVisibilityRights(user);
      return apps.filter(app => visibilityRights.includes(app.launchpad_visibility));
    }

    // Else return solely on access rights
    return apps;
  }

  /**
   * Retrieves information about a single user.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async getUser(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;

    const foundUser = await User.findOne({
      where: { uuid },
      include: [{
        model: Organization,
        attributes: ['id', 'name', 'logo'],
        through: { attributes: ['admin_role'], as: "user_organization" },
        include: [
          { model: OrganizationSystem, attributes: ['id', 'name', 'logo'] },
        ],
      },
      {
        model: Language,
        attributes: ['tag', 'english_name'],
      },
      ],
    });
    if (!foundUser) {
      return errors.notFound(res);
    }
    return res.send({
      data: foundUser,
    });
  }

  /**
   * Retrieves all users (of any status) with pagination.
   *
   * Search matches email, first/last/full name, and full or partial UUID. Results are
   * ranked by relevance unless an explicit sort is requested. Ordering, filtering, and
   * pagination are all applied in SQL so a page is a true slice of the whole result set.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async getAllUsers(req: Request, res: Response): Promise<Response> {
    const { offset, limit, query, admin_role, academy_online, sort, order } = (req.query as unknown) as GetAllUsersQuery;

    const include = [{
      model: Organization,
      attributes: ['id', 'name', 'logo', 'system_id'],
      through: { attributes: ['admin_role'], as: 'user_organization' },
    },
    {
      model: Language,
      attributes: ['tag', 'english_name'],
    }];

    const searchTerm = query?.trim() ?? '';
    const filterClauses: string[] = [];

    if (admin_role && admin_role.length > 0) {
      const escapedRoles = admin_role.map((role) => sequelize.escape(role)).join(', ');
      filterClauses.push(
        `EXISTS (SELECT 1 FROM \`user_organizations\` \`uo\` WHERE \`uo\`.\`user_id\` = \`User\`.\`uuid\` AND \`uo\`.\`admin_role\` IN (${escapedRoles}))`,
      );
    }

    if (academy_online && academy_online.length > 0) {
      const escapedValues = academy_online.map((value) => sequelize.escape(value)).join(', ');
      const activeOnly = !academy_online.includes(0)
        ? ' AND (`User`.`academy_online_expires` IS NULL OR `User`.`academy_online_expires` > NOW())'
        : '';
      filterClauses.push(`(\`User\`.\`academy_online\` IN (${escapedValues})${activeOnly})`);
    }

    const buildWhere = (searchClause: string | null): WhereOptions | undefined => {
      const clauses = [...filterClauses, ...(searchClause ? [searchClause] : [])];
      if (clauses.length === 0) {
        return undefined;
      }
      return Sequelize.literal(clauses.join(' AND ')) as unknown as WhereOptions;
    };

    const requestedSort = sort ?? (searchTerm ? 'relevance' : 'last_name');
    const useRelevance = requestedSort === 'relevance' && !!searchTerm;
    // Relevance is meaningless without a search term, so fall back to the default sort.
    const resolvedSort = requestedSort === 'relevance' && !searchTerm ? 'last_name' : requestedSort;
    const resolvedOrder = (order ?? (DESC_BY_DEFAULT_SORTS.has(resolvedSort) ? 'desc' : 'asc')).toUpperCase();
    const sortColumn = USER_SORT_COLUMNS[resolvedSort] ?? USER_SORT_COLUMNS.last_name;

    const buildOrder = (relevanceAvailable: boolean): string => {
      const parts: string[] = [];
      if (useRelevance && relevanceAvailable) {
        parts.push(`\`relevance\` ${resolvedOrder}`);
      } else {
        parts.push(`\`User\`.\`${sortColumn}\` ${resolvedOrder}`);
      }
      // Deterministic tiebreakers keep pagination stable across pages.
      const tiebreakers = ['last_name', 'first_name', 'uuid']
        .filter((column) => useRelevance || column !== sortColumn)
        .map((column) => `\`User\`.\`${column}\` ASC`);
      return [...parts, ...tiebreakers].join(', ');
    };

    const runSearch = async (searchClause: string | null, relevanceExpression: string | null) => {
      const where = buildWhere(searchClause);
      const total = await User.count({ ...(where && { where }) });
      if (total === 0) {
        return { total, uuids: [] as string[] };
      }
      const rows = await User.findAll({
        attributes: [
          'uuid',
          ...(relevanceExpression
            ? [[Sequelize.literal(relevanceExpression), 'relevance'] as ProjectionAlias]
            : []),
        ],
        ...(where && { where }),
        order: Sequelize.literal(buildOrder(!!relevanceExpression)),
        offset,
        limit,
        raw: true,
      });
      return { total, uuids: (rows as unknown as Array<{ uuid: string }>).map((row) => row.uuid) };
    };

    const criteria = searchTerm ? buildUserSearchCriteria(searchTerm) : null;
    const result = await runSearch(criteria?.match ?? null, criteria?.relevance ?? null);

    if (result.uuids.length === 0) {
      return res.send({ meta: { offset, limit, total: result.total }, data: [] });
    }

    const users = await User.findAll({
      where: { uuid: { [Op.in]: result.uuids } },
      include,
    });

    // findAll does not preserve the ordering of an IN list, so restore the ranked order.
    const usersByUUID = new Map(users.map((user) => [user.uuid, user]));
    const data = result.uuids.map((uuid) => usersByUUID.get(uuid)).filter(Boolean);

    return res.send({
      meta: { offset, limit, total: result.total },
      data,
    });
  }

  /**
   * Retrieves a list of all Applications that a User has access to.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async getAllUserApplications(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { type } = req.query as GetAllUserApplicationsQuery;

    const criteria: WhereOptions[] = [{ hide_from_user_apps_api: false }];
    if (type) {
      criteria.push({ app_type: type });
    }

    const defaultAccessApps = await Application.findAll({
      where: { default_access: 'all' },
    });

    const foundApps = await Application.findAll({
      where: criteria.length > 1 ? { [Op.and]: criteria } : criteria[0],
      include: [
        {
          model: User,
          through: { attributes: [] },
          where: { uuid },
          attributes: [],
        },
      ],
    });

    const appIds = new Set<number>();
    const uniqueApps = [...defaultAccessApps, ...foundApps].map((a) => a.get()).filter((a) => {
      if (appIds.has(a.id)) return false;
      appIds.add(a.id);
      return true;
    });

    return res.send({
      data: {
        applications: uniqueApps,
      },
    });
  }

  /**
   * Helper for retrieving a user's 'library' type applications only (internal).
   *
   * @param uuid - User identifier to search on.
   * @returns Array of library applications user has access to.
   */
  public async getUserLibraryApplications(uuid: string) {
    const foundLibs = await Application.findAll({
      where: { app_type: 'library' },
      include: [
        {
          model: User,
          through: { attributes: [] },
          where: { uuid },
          attributes: [],
        },
      ],
    });
    return foundLibs.map((l) => l.get()) || [];
  }

  /**
   * Retrieves a list of all Organizations a User is associated with.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async getAllUserOrganizations(req: Request, res: Response): Promise<Response> {
    const { uuid } = (req.params as unknown) as UserUUIDParams;
    const foundOrgs = await Organization.findAll({
      include: [
        {
          model: User,
          through: { attributes: [] },
          where: { uuid },
          attributes: [],
        },
      ],
    });

    return res.send({
      data: {
        organizations: foundOrgs.map((o) => o.get()) || [],
      },
    });
  }

  /**
   * Retrieves a list of all Organizations each of a list of Users is associated with.
   * 
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns - The fulfilled API response.
   */
  public async getMultipleUserOrganizations(req: Request, res: Response): Promise<Response> {
    const { uuids } = req.query as { uuids: string[] };

    const foundUsers = await User.findAll({
      where: { uuid: uuids },
      include: [
        {
          model: Organization,
          attributes: ['name'],
          through: { attributes: [] },
        },
      ],
    });

    // return a map of user UUIDs to their associated organizations
    const orgMap = foundUsers.reduce((acc, curr) => {
      acc[curr.get('uuid')] = curr.get('organizations') as { name: string }[] || [];
      return acc;
    }, {} as Record<string, { name: string }[]>);

    return res.send({
      data: orgMap,
    });
  }

  /**
   * Finds a user by email, then resolves their principal attributes in order to initiate an SSO session.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async resolvePrincipalAttributes(req: Request, res: Response): Promise<Response> {
    const { username } = req.query as ResolvePrincipalAttributesQuery;

    // Decide which attribute to match a record with
    const getAttrMatchKey = (username) => {
      if (username.includes('@')) {
        return 'email';
      }
      if (UUID_V4_REGEX.test(username)) {
        return 'uuid';
      }
      return 'external_subject_id';
    };
    const attrMatchKey = getAttrMatchKey(username);
    const attrMatch = {
      [attrMatchKey]: attrMatchKey === 'email' ? normalizeEmail(username) : username,
    };

    const foundUser = await User.findOne({
      where: {
        [Op.and]: [
          attrMatch,
          { disabled: false },
          { expired: false },
        ],
      },
      include: [{
        model: Organization,
        include: [{
          model: OrganizationSystem,
          attributes: ['id', 'name', 'logo'],
        }],
        attributes: ['id', 'name', 'logo'],
        through: { attributes: [] },
      },
      {
        model: Language,
        attributes: ['tag', 'english_name'],
      }],
    });
    // CAS parses any body as attributes, so an error body would become junk principal attributes.
    if (!foundUser) {
      return res.send({});
    }
    await foundUser.update({ last_access: new Date() });
    const policyStatus = await getPolicyStatus(foundUser.uuid);

    return res.send({
      uuid: foundUser.uuid,
      email: foundUser.email,
      first_name: foundUser.first_name,
      last_name: foundUser.last_name,
      organizations: foundUser.get('organizations') || [],
      user_type: foundUser.user_type || null,
      bio_url: foundUser.bio_url || '',
      time_zone: foundUser.time_zone || '',
      verify_status: foundUser.verify_status,
      picture: foundUser.avatar || DEFAULT_AVATAR,
      avatar: foundUser.avatar || DEFAULT_AVATAR, // CAS claims-map picture=avatar reads this; without it CAS falls back to the delegated IdP's raw picture
      lang: foundUser.get('language')?.tag || 'en-US',
      academy_online: foundUser.get('academy_online') || 0,
      policy_status: policyStatus.map((s) => `${s.document_type}:${s.status}`),
    });
  }

  /**
   * Updates a User record.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async updateUser(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const props = req.body as UpdateUserBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const isExternalUser = foundUser.external_subject_id !== null;
    const isAPIUser = !!req.isAPIUser;
    const updateObj: Record<string, string | boolean> = {};
    const updatableKeys = [
      'first_name',
      'last_name',
      'bio_url',
      'user_type',
      'time_zone',
      'student_id',
      'verify_status',
      'lang',
      'mktg_email_opt_in',
    ];

    // External users cannot update name fields as they are managed by the external identity provider (or rather, will be overwritten on next login), and allowing updates to them would cause confusion.
    const unallowedExternalKeys = ['first_name', 'last_name'];
    
    // Only API actors can update verification status
    const apiUserOnlyKeys = ['verify_status'];
    
    // Filter out any keys that shouldn't be updated based on user type and requestor
    const allowedKeys = updatableKeys.filter((k) => (
      (!isExternalUser || !unallowedExternalKeys.includes(k))
      && (isAPIUser || !apiUserOnlyKeys.includes(k))
    ));
    let mktgOptInChange: boolean | undefined;
    Object.entries(props).forEach(([key, value]) => {
      if (!allowedKeys.includes(key)) return;
      if (key === 'mktg_email_opt_in') {
        mktgOptInChange = value as boolean;
        return;
      }
      updateObj[key] = value;
    });

    const updatedUser = await foundUser.update(updateObj);

    if (typeof mktgOptInChange === 'boolean') {
      const actorUuid = req.userUUID ?? null;
      const isSelf = !isAPIUser && actorUuid === uuid;
      // Onboarding sets the opt-in via this PATCH before /auth/complete-registration runs.
      const isRegistration = isSelf && !updatedUser.registration_complete;
      let source: MarketingConsentSource = isAPIUser ? 'API' : (isSelf ? 'USER_SELF_SERVICE' : 'ADMIN');
      let reason: MarketingConsentReason;
      if (isRegistration) {
        source = 'REGISTRATION';
        reason = 'INITIAL_REGISTRATION';
      } else if (isSelf) {
        reason = mktgOptInChange ? 'USER_OPT_IN' : 'USER_UNSUBSCRIBE';
      } else {
        reason = 'ADMIN_ADJUSTMENT';
      }
      await recordConsentChange({
        user: updatedUser,
        newValue: mktgOptInChange,
        source,
        reason,
        actorUserUuid: actorUuid,
      });
      await updatedUser.reload();
    }

    // update name on libraries if necessary
    if (updateObj.first_name || updateObj.last_name) {
      const userLibRecords = await this.getUserLibraryApplications(uuid);
      const userLibs = userLibRecords.map((l) => LibraryController.getLibraryIdentifierFromAppURL(l.main_url));
      if (userLibs.length) {
        const libController = new LibraryController();
        await Promise.allSettled(
          userLibs.map((lib) =>
            libController.updateLibraryUserName(
              lib,
              uuid,
              `${foundUser.get('first_name')} ${foundUser.get('last_name')}`),
          ),
        );
      }
    }

    EventSubscriberEmitter.emit('user:updated', updatedUser.get({ plain: true }))

    return res.send({
      data: foundUser,
    });
  }

  public async updateUserAcademyOnline(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { academy_online, academy_online_expires_in_days } = req.body as UpdateUserAcademyOnlineBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    let academy_online_expires: Date | null = null;
    if (typeof academy_online_expires_in_days === 'number' && academy_online_expires_in_days > 0) {
      academy_online_expires = new Date();
      academy_online_expires.setDate(academy_online_expires.getDate() + academy_online_expires_in_days);
    } else if (typeof academy_online_expires_in_days === 'number' && academy_online_expires_in_days === 0) {
      // if 0 is explicitly passed, set to null (no expiration)
      academy_online_expires = null;
    } else {
      // if not specified, default to 186 days (6 months)
      academy_online_expires = new Date();
      academy_online_expires.setDate(academy_online_expires.getDate() + 186);
    }

    const updatedUser = await foundUser.update({
      academy_online,
      academy_online_expires,
    });

    EventSubscriberEmitter.emit('user:updated', updatedUser.get({ plain: true }))

    return res.send({
      data: updatedUser,
    });
  }

  public async updateUserAvatar(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const avatarFile = req.file;
    if (!avatarFile) {
      return errors.badRequest(res);
    }

    const avatarURL = await storeAvatar(foundUser, avatarFile.buffer);
    const updated = await foundUser.update({ avatar: avatarURL, avatar_source: 'upload' });

    EventSubscriberEmitter.emit('user:updated', updated.get({ plain: true }));

    return res.send({
      data: {
        uuid: foundUser.uuid,
        avatar: avatarURL,
        avatar_source: updated.avatar_source,
      },
    });
  }

  /**
   * Resets a User's avatar to the default and deletes their stored image. Users linked to an
   * external IdP go back to their IdP photo, which is fetched again on their next sign-in.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async resetUserAvatar(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const { client, bucket, domain } = getAvatarStorage();
    if (foundUser.avatar?.startsWith(`https://${domain}/avatars/`)) {
      await client.send(new DeleteObjectCommand({
        Bucket: bucket,
        Key: new URL(foundUser.avatar).pathname.slice(1),
      }));
    }

    const updated = await foundUser.update({
      avatar: DEFAULT_AVATAR,
      avatar_source: foundUser.external_subject_id ? 'idp' : 'default',
    });

    EventSubscriberEmitter.emit('user:updated', updated.get({ plain: true }));

    return res.send({
      data: {
        uuid: foundUser.uuid,
        avatar: DEFAULT_AVATAR,
        avatar_source: updated.avatar_source,
      },
    });
  }

  /**
   * Updates a User's email given a valid verification code is provided.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async updateUserEmail(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { code, email } = req.body as UpdateUserEmailBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const verification = await new EmailVerificationController().checkVerification(email, code);
    if (!verification || !verification.uuid || !verification.email) {
      return errors.badRequest(res);
    }

    const existingUser = await User.findOne({ where: { email: verification.email } });
    if (existingUser) {
      return errors.badRequest(res);
    }

    const updatedUser = await foundUser.update({ email: verification.email });

    // update email on libraries if necessary
    const userLibRecords = await this.getUserLibraryApplications(uuid);
    const userLibs = userLibRecords.map((l) => LibraryController.getLibraryIdentifierFromAppURL(l.main_url));
    if (userLibs.length) {
      const libController = new LibraryController();
      await Promise.allSettled(
        userLibs.map((lib) =>
          libController.updateLibraryUserEmail(lib, uuid, verification.email),
        ),
      );
    }

    EventSubscriberEmitter.emit('user:updated', updatedUser.get({ plain: true }))

    return res.send({
      data: {
        uuid: foundUser.uuid,
        email: verification.email,
      },
    });
  }

  /**
   * Updates a User's admin role in a specified Organization.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async updateUserOrganizationAdminRole(req: Request, res: Response): Promise<Response> {
    const { orgID, uuid } = (req.params as unknown) as UserOrganizationIDParams;
    const { admin_role } = req.body as UpdateUserOrganizationAdminRoleBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const [userOrg, created] = await UserOrganization.findOrCreate({
      where: {
        user_id: uuid,
        organization_id: orgID,
      },
      defaults: { admin_role },
    });
    const oldRole = created ? null : userOrg.get('admin_role');
    if (!created) {
      await userOrg.update({ admin_role });
    }
    if (oldRole !== admin_role) {
      EventSubscriberEmitter.emit('user_organization:admin_role_updated', {
        user_id: uuid,
        organization_id: Number(orgID),
        admin_role,
      });
    }

    return res.send({
      data: {
        uuid: foundUser.get('uuid'),
        organization_id: orgID,
        admin_role,
      },
    });
  }

  /**
   * Updates a User's password given the correct current password is provided.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async updateUserPassword(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { old_password, new_password } = req.body as UpdateUserPasswordBody;

    const foundUser = await User.unscoped().findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    if (!foundUser.password) {
      return errors.badRequest(res); // likely an external IdP user
    }

    const passMatch = await bcrypt.compare(old_password, foundUser.password);
    if (!passMatch) {
      return errors.unauthorized(res);
    }

    const hashed = await bcrypt.hash(new_password, 10);
    await foundUser.update({ password: hashed, last_password_change: new Date() });

    return res.send({
      data: {
        uuid: foundUser.uuid,
      },
    });
  }

  /**
   * Directly sets a User's password on behalf of an administrator, without requiring the
   * user's current password. Intended for use by API actors with elevated permissions only.
   *
   * Refuses developer accounts and accounts linked to an external identity provider. All of
   * the target's active sessions are destroyed so that a session established under the old
   * password cannot outlive the reset.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async updateUserPasswordDirect(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { new_password } = req.body as UpdateUserPasswordDirectBody;
    const actingUserID = req.XUserID;

    // unscoped() because the default User scope excludes `password`
    const foundUser = await User.unscoped().findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    if (foundUser.is_developer) {
      return errors.forbidden(res, 'Password changes for developer accounts are not permitted through this endpoint.');
    }

    if (foundUser.external_idp || foundUser.external_subject_id) {
      return errors.badRequest(res, 'User is linked to an external identity provider. Password changes are not supported for these accounts.');
    }

    // UserNote.created_by_id is a non-null foreign key, so verify the acting admin exists
    // before writing the password, rather than failing the audit note afterwards.
    const actingUser = await User.findOne({ where: { uuid: actingUserID } });
    if (!actingUser) {
      return errors.badRequest(res, 'The user specified in the X-User-ID header was not found.');
    }

    const hashed = await bcrypt.hash(new_password, 10);
    await foundUser.update({ password: hashed, last_password_change: new Date() });

    await Session.destroy({ where: { user_id: uuid } });

    // Outstanding self-service recovery links stay valid for an hour and are only cleared when
    // used or expired (AuthController.sendResetPasswordLink / resetPassword). Left in place, one
    // could overwrite the password an administrator just set.
    await ResetPasswordToken.destroy({ where: { uuid } });

    // The password change is already committed; a failed audit note must not fail the request.
    try {
      await UserNote.create({
        user_id: uuid,
        content: 'Password was reset by an administrator via the LibreOne API.',
        created_by_id: actingUserID,
        updated_by_id: actingUserID,
      });
    } catch (e) {
      console.warn(`Error writing password reset audit note for user "${uuid}":`);
      console.warn(e);
    }

    return res.send({
      data: {
        uuid: foundUser.uuid,
        sessions_invalidated: true,
      },
    });
  }

  /**
   * Updates a user's existing Verification Request when in an unlocked state.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async updateUserVerificationRequest(req: Request, res: Response): Promise<Response> {
    const { uuid } = (req.params as unknown) as UserUUIDParams;
    const props = req.body as UpdateUserVerificationRequestBody;

    const foundUser = await User.findByPk(uuid);
    if (!foundUser) {
      return errors.notFound(res);
    }
    const foundVerificationReq = await VerificationRequest.findOne({ where: { user_id: uuid } });
    if (!foundVerificationReq) {
      return errors.notFound(res);
    }
    if (!['open', 'needs_change'].includes(foundVerificationReq.get('status'))) {
      return errors.badRequest(res);
    }

    const updateRes = await new VerificationRequestController().updateVerificationRequestByUser(
      foundVerificationReq.id,
      {
        ...props,
        ...(foundVerificationReq.get('status') === 'needs_change' && {
          status: 'open',
        }),
      },
    );
    if (!updateRes) {
      return errors.internalServerError(res);
    }
    if (foundVerificationReq.get('status') === 'needs_change') {
      await foundUser.update({ verify_status: 'pending' });
    }

    return res.send({ data: updateRes.get() });
  }

  /**
   * Deletes a User's association with a specified Application, indicating they should no
   * longer have access to that application.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async deleteUserApplication(req: Request, res: Response): Promise<Response> {
    const { uuid, applicationID } = (req.params as unknown) as UserApplicationIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const foundUserApp = await UserApplication.findOne({
      where: {
        user_id: uuid,
        application_id: applicationID,
      },
    });
    if (!foundUserApp) {
      return errors.notFound(res);
    }
    const foundApp = await Application.findByPk(applicationID);
    if (!foundApp) {
      return errors.notFound(res);
    }

    // deactivate library user if necessary
    if (foundApp.get('app_type') === 'library') {
      const lib = LibraryController.getLibraryIdentifierFromAppURL(foundApp.get('main_url'));
      const libController = new LibraryController();
      await libController.deactivateLibraryUser(lib, uuid);
    }

    await foundUserApp.destroy();

    return res.send({});
  }

  /**
   * Removes a User's association with a specified Organization.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async deleteUserOrganization(req: Request, res: Response): Promise<Response> {
    const { uuid, orgID } = (req.params as unknown) as UserOrganizationIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const foundUserOrg = await UserOrganization.findOne({
      where: {
        user_id: uuid,
        organization_id: orgID,
      },
    });
    if (!foundUserOrg) {
      return errors.notFound(res);
    }

    const oldRole = foundUserOrg.get('admin_role');
    await foundUserOrg.destroy();
    EventSubscriberEmitter.emit('user:updated', foundUser.get({ plain: true }));

    return res.send({});
  }

  /**
   * Removes a User's admin role in a specified Organization.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async deleteUserOrganizationAdminRole(req: Request, res: Response): Promise<Response> {
    const { uuid, orgID } = (req.params as unknown) as UserOrganizationIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const foundUserOrg = await UserOrganization.findOne({
      where: {
        user_id: uuid,
        organization_id: orgID,
      },
    });
    if (!foundUserOrg) {
      return errors.notFound(res);
    }

    const oldRole = foundUserOrg.get('admin_role');
    await foundUserOrg.update({ admin_role: null });
    if (oldRole) {
      EventSubscriberEmitter.emit('user_organization:admin_role_updated', {
        user_id: uuid,
        organization_id: Number(orgID),
        admin_role: null,
      });
    }

    return res.send({});
  }

  /**
   * Initiates a request to delete a user account. This will create a new DeleteAccountRequest.
   * If the user is an admin in any organization, the request will be rejected and must be handled manually.
   * 
   * @param req - Incoming API request
   * @param res - Outgoing API response
   * @returns - The fulfilled API response
   */
  public async initDeleteAccount(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const foundUserOrgs = await UserOrganization.findAll({
      where: { user_id: uuid },
    });

    // Check if user has admin role in any organization
    const adminOrgs = foundUserOrgs.filter((uo) => uo.admin_role) || [];
    if (adminOrgs.length > 0) {
      return errors.badRequest(res, "User is an admin in one or more organizations. Please contact support to proceed with account deletion.");
    }

    const foundRequest = await DeleteAccountRequest.findOne({
      where: { user_id: uuid },
      order: [['requested_at', 'DESC']],
    });
    if (foundRequest) {
      return errors.badRequest(res, "A request to delete this account has already been initiated.");
    }

    const requested_at: Date = new Date();
    await DeleteAccountRequest.create({
      user_id: uuid,
      status: 'pending',
      requested_at,
    });

    const authController = new AuthController();
    const webhookPromises = [
      //authController.notifyConductorOfDeleteAccountRequest(foundUser),
      authController.notifyADAPTOfDeleteAccountRequest(foundUser),
    ];

    await Promise.allSettled(webhookPromises); // fire and forget
    EventSubscriberEmitter.emit('user:delete_requested', {
      id: foundUser.uuid,
      requested_at,
    })

    return res.send({
      msg: "Request to delete account has been successfully initiated.",
      data: {}
    })
  }

  public async checkAccountDeletionStatusInternal(uuid: string): Promise<{
    pending: boolean,
    final_date: string
  } | {
    pending: false
  }> {

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return { pending: false };
    }

    const foundRequest = await DeleteAccountRequest.findOne({
      where: { user_id: uuid },
      order: [['requested_at', 'DESC']],
    });

    if (!foundRequest) {
      return { pending: false };
    }

    const finalDate = foundRequest.requested_at.setDate(foundRequest.requested_at.getDate() + 30);

    return {
      pending: foundRequest.status === 'pending',
      final_date: new Date(finalDate).toISOString(),
    }
  }

  /**
   * Disables a user account and sets the reason and date.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async disableUser(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { disabled_reason } = req.body as DisableUserBody;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    if (foundUser.disabled) {
      return errors.badRequest(res, "User is already disabled.");
    }

    await foundUser.update({
      disabled: true,
      disabled_reason,
      disabled_date: new Date()
    });

    EventSubscriberEmitter.emit('user:updated', foundUser.get({ plain: true }))

    return res.send({
      data: {
        uuid: foundUser.uuid,
        disabled: true,
        disabled_reason: foundUser.disabled_reason,
        disabled_date: foundUser.disabled_date
      }
    });
  }

  /**
   * Re-Enables a user account.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async reEnableUser(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    if (!foundUser.disabled) {
      return errors.badRequest(res, "User is already enabled.");
    }

    await foundUser.update({
      disabled: false,
      disabled_reason: null,
      disabled_date: null
    });

    EventSubscriberEmitter.emit('user:updated', foundUser.get({ plain: true }))

    return res.send({
      data: {
        uuid: foundUser.uuid,
        disabled: false
      }
    });
  }

  /**
   * Deletes a user account.
   *
   * @param req - Incoming API request.
   * @param res - Outgoing API response.
   * @returns The fulfilled API response.
   */
  public async deleteUser(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    await Session.destroy({ where: { user_id: uuid } });
    await foundUser.destroy();

    return res.send({ data: {} });
  }

  public async getNotes(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { page, limit } = req.query as UserNotesQuery;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const offset = (Number(page) - 1) * Number(limit);

    const notes = await UserNote.findAll({
      where: { user_id: uuid },
      include: [
        { model: User, as: 'created_by_user', attributes: ['uuid', 'first_name', 'last_name', 'email'] },
        { model: User, as: 'updated_by_user', attributes: ['uuid', 'first_name', 'last_name', 'email'] },
      ],
      order: [['updated_at', 'DESC']],
      offset,
      limit: Number(limit),
    });

    const total = await UserNote.count({ where: { user_id: uuid } });
    const has_more = offset + notes.length < total;

    return res.send({
      data: {
        notes,
        total,
        has_more
      }
    });
  }

  public async createNote(req: Request, res: Response): Promise<Response> {
    const { uuid } = req.params as UserUUIDParams;
    const { content } = req.body as UserNoteBody;
    const created_by_id = req.XUserID;

    const foundUser = await User.findOne({ where: { uuid } });
    if (!foundUser) {
      return errors.notFound(res);
    }

    const newNote = await UserNote.create({
      user_id: uuid,
      content,
      created_by_id,
      updated_by_id: created_by_id,
    });

    await newNote.reload({
      include: [
        { model: User, as: 'created_by_user', attributes: ['uuid', 'first_name', 'last_name', 'email'] },
        { model: User, as: 'updated_by_user', attributes: ['uuid', 'first_name', 'last_name', 'email'] },
      ],
    });

    return res.status(201).send({ data: newNote });
  }

  public async updateNote(req: Request, res: Response): Promise<Response> {
    const { noteID } = req.params as UserNoteIDParams;
    const { content } = req.body as UserNoteBody;
    const updated_by_id = req.XUserID;

    const foundNote = await UserNote.findByPk(noteID);
    if (!foundNote) {
      return errors.notFound(res);
    }

    await foundNote.update({
      content: content,
      updated_by_id,
    });

    await foundNote.reload({
      include: [
        { model: User, as: 'created_by_user', attributes: ['uuid', 'first_name', 'last_name', 'email'] },
        { model: User, as: 'updated_by_user', attributes: ['uuid', 'first_name', 'last_name', 'email'] },
      ],
    });

    return res.send({ data: foundNote });
  }

  public async deleteNote(req: Request, res: Response): Promise<Response> {
    const { noteID } = req.params as UserNoteIDParams;

    const foundNote = await UserNote.findByPk(noteID);
    if (!foundNote) {
      return errors.notFound(res);
    }

    await foundNote.destroy();

    return res.send({ data: {} });
  }

  public determineLaunchpadVisibilityRights(user: User): ApplicationLaunchpadVisibility[] {
    const visibilityRights: ApplicationLaunchpadVisibility[] = ['all'];

    if (user.user_type === 'student') {
      visibilityRights.push('students');
      return visibilityRights;
    }

    if (user.user_type === 'instructor') {
      visibilityRights.push('instructors');
      if (user.verify_status === 'verified') {
        visibilityRights.push('verified_instructors');
      }
    }

    return visibilityRights;
  }

  private async generateHashedRandomPassword(): Promise<string | null> {
    try {
      const randomPassword = generateSecureRandomString(32);
      return await bcrypt.hash(randomPassword, 12);
    } catch (err) {
      return null;
    }
  }
}

import { SignJWT, jwtVerify } from 'jose';
import { Op } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';
import { sequelize } from '@server/models';
import { PendingExternalProvision, type PendingExternalProfile } from '@server/models/PendingExternalProvision';
import { User } from '@server/models/User';
import { getCASBaseURL, getProductionURL, isValidServiceURIForRedirect } from '@server/helpers';
import { type ConsentLocale, consentTextVersion, getRegistrationVersionIds, recordAcceptances } from './policies';

const HOLD_MS = 30 * 60 * 1000;
const CONSENT_SECRET = new TextEncoder().encode(process.env.SESSION_SECRET);
// Distinct audience so a consent token can never verify as a session JWT.
const consentAudience = () => `${getProductionURL()}/consent`;

export type ConsentClaims = { sub: string; tokenId: string; service: string | null };

export class ConsentTokenError extends Error {}

/** Holds a first-time SSO profile until the user acknowledges the policies. Purges expired holds. */
export async function holdExternalProfile(sub: string, email: string, profile: PendingExternalProfile): Promise<void> {
  await PendingExternalProvision.destroy({ where: { expires_at: { [Op.lt]: new Date() } } });
  await PendingExternalProvision.upsert({
    sub,
    email,
    profile,
    token_id: uuidv4(),
    expires_at: new Date(Date.now() + HOLD_MS),
  });
}

export async function findLivePending(sub: string): Promise<PendingExternalProvision | null> {
  return PendingExternalProvision.findOne({ where: { sub, expires_at: { [Op.gt]: new Date() } } });
}

/** Rotates the hold's token id, so only the newest consent link works. */
export async function issueConsentToken(pending: PendingExternalProvision, service: string | null): Promise<string> {
  const tokenId = uuidv4();
  await pending.update({ token_id: tokenId });
  return new SignJWT({ service: service && isValidServiceURIForRedirect(service) ? service : null })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(pending.sub)
    .setJti(tokenId)
    .setIssuer(getProductionURL())
    .setAudience(consentAudience())
    .setIssuedAt()
    .setExpirationTime(Math.floor(pending.expires_at.getTime() / 1000))
    .sign(CONSENT_SECRET);
}

export async function verifyConsentToken(token: string): Promise<{ claims: ConsentClaims; pending: PendingExternalProvision }> {
  let claims: ConsentClaims;
  try {
    const { payload } = await jwtVerify(token, CONSENT_SECRET, {
      issuer: getProductionURL(),
      audience: consentAudience(),
    });
    claims = {
      sub: payload.sub as string,
      tokenId: payload.jti as string,
      service: (payload.service as string | null) ?? null,
    };
  } catch {
    throw new ConsentTokenError('Invalid or expired consent token');
  }
  const pending = await findLivePending(claims.sub);
  if (!pending || pending.token_id !== claims.tokenId) {
    throw new ConsentTokenError('Consent token already used or superseded');
  }
  return { claims, pending };
}

/** Where to send the user after consent: back through their IdP to the original Service. */
export function postConsentURL(externalIdp: string, service: string | null): string {
  const params = new URLSearchParams({
    client_name: externalIdp,
    service: service ?? `${getProductionURL()}/api/v1/auth/cas-callback`,
  });
  return `${getCASBaseURL()}/cas/clientredirect?${params.toString()}`;
}

export type AcceptConsentParams = {
  token: string;
  locale: ConsentLocale;
  ipAddress: string | null;
  userAgent: string | null;
};

/** Creates the account & both acceptances and consumes the hold in one transaction. */
export async function acceptConsent(params: AcceptConsentParams): Promise<{ user: User; redirectTo: string }> {
  const { claims, pending } = await verifyConsentToken(params.token);
  const versionIds = await getRegistrationVersionIds();
  const { profile } = pending;

  const user = await sequelize.transaction(async (transaction) => {
    const consumed = await PendingExternalProvision.destroy({
      where: { sub: claims.sub, token_id: claims.tokenId },
      transaction,
    });
    if (consumed !== 1) {
      throw new ConsentTokenError('Consent token already used or superseded');
    }
    const user = await User.create({
      uuid: uuidv4(),
      external_subject_id: claims.sub,
      email: pending.email,
      first_name: profile.first_name,
      last_name: profile.last_name,
      avatar: profile.avatar,
      disabled: false,
      expired: false,
      legacy: false,
      ip_address: profile.ip_address,
      verify_status: 'not_attempted',
      external_idp: profile.external_idp,
      last_access: new Date(),
      registration_type: 'self',
    }, { transaction });
    await recordAcceptances({
      userId: user.uuid,
      versionIds,
      method: 'registration',
      actor: 'self',
      sourceService: 'libreone',
      consentTextVersion: consentTextVersion(params.locale),
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      transaction,
    });
    return user;
  });

  return { user, redirectTo: postConsentURL(profile.external_idp, claims.service) };
}

export async function declineConsent(token: string): Promise<void> {
  const { claims } = await verifyConsentToken(token);
  await PendingExternalProvision.destroy({ where: { sub: claims.sub, token_id: claims.tokenId } });
}

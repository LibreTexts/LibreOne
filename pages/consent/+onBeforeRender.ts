import type { PageContextServer } from "vike/types";
import { getProductionLoginURL } from "@server/helpers";
import { getBindingVersions } from "@server/services/policies";
import { ConsentTokenError, verifyConsentToken } from "@server/services/ssoConsent";

/**
 * Shows the policy acknowledgement step for a first-time SSO sign-in held by external-provision.
 * Any invalid, expired or used token sends the user back to sign in.
 *
 * @param pageContext - The current server-side page rendering context.
 * @returns New pageContext object with props or a redirect.
 */
export default async function onBeforeRender(pageContext: PageContextServer) {
  const token = new URLSearchParams(pageContext.urlParsed.search).get("t");
  if (!token) {
    return { pageContext: { redirectTo: getProductionLoginURL() } };
  }

  try {
    const { pending } = await verifyConsentToken(token);
    const bindings = await getBindingVersions();
    return {
      pageContext: {
        pageProps: {
          token,
          email: pending.email,
          firstName: pending.profile.first_name,
          termsURL: bindings.terms_of_service.current?.url ?? "https://libretexts.org/terms-of-service/",
          privacyURL: bindings.privacy_policy.current?.url ?? "https://libretexts.org/privacy",
        },
      },
    };
  } catch (e) {
    if (e instanceof ConsentTokenError) {
      return { pageContext: { redirectTo: getProductionLoginURL() } };
    }
    throw e;
  }
}

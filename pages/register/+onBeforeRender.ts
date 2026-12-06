import { buildLocalizedServerRedirectURL } from "@renderer/helpers";
import {
  getCASBaseURL,
  getProductionLoginURL,
  isValidServiceURIForRedirect,
} from "@server/helpers";
import { getBindingVersions } from "@server/services/policies";
import type { PageContextServer } from "vike/types";

/**
 * Reads search parameters provided in the URL and transforms them to component props. Redirects
 * to the dashboard if the user is already authenticated.
 *
 * @param pageContext - The current server-side page rendering context.
 * @returns New pageContext object with parsed props or redirect URL.
 */
export default async function onBeforeRender(pageContext: PageContextServer) {
  // Redirect if already authenticated
  if (pageContext.isAuthenticated && pageContext.user) {
    const redirectTo = buildLocalizedServerRedirectURL(pageContext, "/profile");
    return {
      pageContext: {
        redirectTo,
      },
    };
  }

  const origSearchParams = pageContext.urlParsed.search;
  const searchParams = new URLSearchParams(origSearchParams);
  const redirectURI = searchParams.get("redirect_uri");
  const serviceParam = searchParams.get("service");

  const loginParams = new URLSearchParams({
    ...origSearchParams,
  });
  const recoveryParams = new URLSearchParams({
    src: `/register?${searchParams.toString()}`,
    ...(redirectURI && { redirect_uri: redirectURI }),
  });
  const googleParams = new URLSearchParams({
    client_name: "GoogleWorkspace",
    locale: "en",
    ...origSearchParams,
  });
  const microsoftParams = new URLSearchParams({
    client_name: "MicrosoftActiveDirectory",
    locale: "en",
    ...origSearchParams,
  });
  const bindings = await getBindingVersions();

  return {
    pageContext: {
      pageProps: {
        termsURL: bindings.terms_of_service.current?.url ?? "https://libretexts.org/terms-of-service/",
        privacyURL: bindings.privacy_policy.current?.url ?? "https://libretexts.org/privacy",
        loginURL: `${getProductionLoginURL()}${loginParams.toString()}`,
        recoveryURL: `/passwordrecovery?${recoveryParams.toString()}`,
        googleRegisterURL: `${getCASBaseURL()}/cas/clientredirect?${googleParams.toString()}`,
        microsoftRegisterURL: `${getCASBaseURL()}/cas/clientredirect?${microsoftParams.toString()}`,
        serviceURL:
          serviceParam && isValidServiceURIForRedirect(serviceParam)
            ? serviceParam
            : undefined,
      },
      loginURL: `${getProductionLoginURL()}${loginParams.toString()}`,
      recoveryURL: `/passwordrecovery?${recoveryParams.toString()}`,
      googleRegisterURL: `${getCASBaseURL()}/cas/clientredirect?${googleParams.toString()}`,
      microsoftRegisterURL: `${getCASBaseURL()}/cas/clientredirect?${microsoftParams.toString()}`,
      serviceURL:
        serviceParam && isValidServiceURIForRedirect(serviceParam)
          ? serviceParam
          : undefined,
    },
  };
}

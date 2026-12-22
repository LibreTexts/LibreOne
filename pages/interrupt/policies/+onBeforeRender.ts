import type { PageContextServer } from 'vike/types';
import { isValidServiceURIForRedirect } from '@server/helpers';
import { Application } from '@server/models';
import { getPolicyStatus } from '@server/services/policies';

/**
 * Returns serviceURL only if it's a LibreOne path (from the SSR gate) or an OAuth authorize URL whose
 * redirect_uri starts with a registered application's CAS service URL. A bare service URL (CAS often
 * reduces OIDC sign-ins to the client's callback) can't be resumed without code/state or a ticket,
 * so it returns that application's login_url (restarts sign-in on the CAS session) or main_url.
 */
async function registeredReturnURL(serviceURL: string | null): Promise<string | null> {
  if (!serviceURL) return null;
  // Base-relative parse rejects //host and /\host, but dot segments can still normalize to
  // a `//host` path (`/.//bad.com`), which browsers treat as another origin.
  const local = new URL(serviceURL, 'http://local');
  if (local.origin === 'http://local') {
    const path = `${local.pathname}${local.search}`;
    return path.startsWith('//') ? null : path;
  }
  if (!isValidServiceURIForRedirect(serviceURL)) return null;
  const service = new URL(serviceURL);
  const redirectURI = service.searchParams.get('redirect_uri');
  const target = redirectURI ?? service.href;
  const apps = await Application.findAll({ attributes: ['cas_service_url', 'main_url', 'login_url'] });
  const app = apps.find((a) => a.cas_service_url && target.startsWith(a.cas_service_url));
  if (!app) return null;
  return redirectURI ? service.href : (app.login_url ?? app.main_url);
}

export default async function onBeforeRender(pageContext: PageContextServer) {
  if (!pageContext.user) {
    const params = new URLSearchParams({ redirectURI: encodeURIComponent(pageContext.urlOriginal) });
    return { pageContext: { redirectTo: `/api/v1/auth/login?${params.toString()}` } };
  }

  const returnTo = (await registeredReturnURL(pageContext.urlParsed.search.service_url ?? null)) ?? '/home';
  const required = (await getPolicyStatus(pageContext.user.uuid))
    .filter((s) => s.status === 'required' && s.required_version)
    .map((s) => s.required_version!);
  if (required.length === 0) {
    return { pageContext: { redirectTo: returnTo } };
  }

  return {
    pageContext: {
      pageProps: {
        returnTo,
        versions: required.map((v) => ({
          id: v.id,
          document_type: v.document_type,
          url: v.url,
          change_summary: v.change_summary,
        })),
      },
    },
  };
}

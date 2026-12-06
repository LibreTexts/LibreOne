import type { PageContextServer } from 'vike/types';
import { isValidServiceURIForRedirect } from '@server/helpers';
import { Application } from '@server/models';
import { getPolicyStatus } from '@server/services/policies';

/**
 * Returns serviceURL only if it's a LibreOne path (from the SSR gate), or a *.libretexts.org URL
 * that (or whose OAuth redirect_uri) starts with a registered application's CAS service URL.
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
  const candidates = [service.href, service.searchParams.get('redirect_uri') ?? ''];
  const apps = await Application.findAll({ attributes: ['cas_service_url'] });
  const matches = apps.some((a) => a.cas_service_url && candidates.some((c) => c.startsWith(a.cas_service_url)));
  return matches ? service.href : null;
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

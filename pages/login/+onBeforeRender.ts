import { getCASBaseURL } from '@server/helpers';
import type { PageContextServer } from 'vike/types';

/**
 * Builds the sign-in page props. CAS sends users here with `service` when it has no SSO session.
 * No "already signed in" redirect: reaching this page means CAS has no session, even if LibreOne does.
 *
 * @param pageContext - The current server-side page rendering context.
 * @returns New pageContext object with parsed props.
 */
export default async function onBeforeRender(pageContext: PageContextServer) {
  const service = new URLSearchParams(pageContext.urlParsed.search).get('service') ?? undefined;
  const serviceParams: Record<string, string> = service ? { service } : {};

  const providerURL = (clientName: string) =>
    `${getCASBaseURL()}/cas/clientredirect?${new URLSearchParams({ client_name: clientName, locale: 'en', ...serviceParams }).toString()}`;

  return {
    pageContext: {
      pageProps: {
        service,
        registerURL: `/register?${new URLSearchParams(serviceParams).toString()}`,
        recoveryURL: `/passwordrecovery?${new URLSearchParams({ src: `/login?${new URLSearchParams(serviceParams).toString()}` }).toString()}`,
        googleLoginURL: providerURL('GoogleWorkspace'),
        microsoftLoginURL: providerURL('MicrosoftActiveDirectory'),
      },
    },
  };
}

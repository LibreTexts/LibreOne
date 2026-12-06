import 'dotenv/config';
import { TRUST_PROXY_HOPS } from './validateEnv';
import 'reflect-metadata';
import { dirname } from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import helmet from 'helmet';
import sirv from 'sirv';
import compression from 'compression';
import { createDevMiddleware, renderPage } from 'vike/server';
import bodyParser from 'body-parser';
import cookieParser from 'cookie-parser';
import { connectDatabase } from './models';
import { APIRouter } from './routes';
import type { Request, Response, NextFunction } from 'express';
import { AuthController } from './controllers/AuthController';
import { UserController } from './controllers/UserController';
import { getProductionURL } from './helpers';
import { getPolicyStatus, hasRequiredPolicies } from './services/policies';
import swaggerUi from 'swagger-ui-express';
import swaggerSpec from './swagger/swagger.json'
import type { PageContext } from '@renderer/types';
import { floodLimit, tieredLimit } from './rateLimiters';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const isProduction = process.env.NODE_ENV === 'production';
const root = `${__dirname}/..`;
const POLICY_GATE_EXEMPT_PAGES = ['/interrupt/policies', '/profile', '/security', '/delete-account'];

const app = express();
app.set('trust proxy', TRUST_PROXY_HOPS);
app.use(helmet.hidePoweredBy()); // TODO: Improve helmet utilization
app.use(compression());
app.use(bodyParser.json());
app.use(cookieParser());

app.use('/health', (_req, res) => {
  res.send({ healthy: true, msg: 'LibreOne is running.' });
});

app.use('/api-docs', floodLimit, tieredLimit, swaggerUi.serve, swaggerUi.setup(swaggerSpec, { explorer: true }));

app.use('/api/v1', floodLimit, tieredLimit, APIRouter);

await connectDatabase();

if (isProduction) {
  app.use(sirv('dist/client'));
} else {
  const { devMiddleware } = await createDevMiddleware({ root });
  app.use(devMiddleware);
}

const clientRouter = express.Router();
clientRouter.route('*').get(async (req: Request, res: Response, next: NextFunction) => {
  const userController = new UserController();
  const { expired, sessionInvalid, isAuthenticated, userUUID } = await AuthController.verifyClientAuthentication(req);
  let user;
  if (isAuthenticated && userUUID) {
    user = await userController.getUserInternal(userUUID, true);
  }

  const gatewayExcludePathPrefixes = ['/passwordrecovery', '/complete-registration', '/consent'];
  const pathExcluded = !!gatewayExcludePathPrefixes.find((p) => req.path.includes(p));

  const triedGateway = process.env.NODE_ENV === 'development' ? true : req.cookies.one_tried_gateway;

  if (!isAuthenticated && !pathExcluded && !triedGateway) {
    const redirParams = new URLSearchParams({
      redirectURI: encodeURIComponent(req.url),
      tryGateway: 'true',
    });
    return res.redirect(307, `/api/v1/auth/login?${redirParams.toString()}`);
  }

  if (expired) {
    const redirParams = new URLSearchParams({
      redirectURI: encodeURIComponent(req.url),
    });
    return res.redirect(307, `/api/v1/auth/login?${redirParams.toString()}`);
  }

  if (sessionInvalid) {
    return res.redirect(307, '/api/v1/auth/logout');
  }

  const policyGateExempt = POLICY_GATE_EXEMPT_PAGES.some((p) => req.path.startsWith(p));
  if (user && !policyGateExempt && hasRequiredPolicies(await getPolicyStatus(user.uuid))) {
    // Client-side navigation: a non-JSON 404 makes vike reload the page, which hits this gate as HTML.
    if (req.path.endsWith('.pageContext.json')) {
      return res.status(404).end();
    }
    return res.redirect(307, `/interrupt/policies?${new URLSearchParams({ service_url: req.originalUrl })}`);
  }

  const pageContextInit: PageContext = {
    isAuthenticated,
    urlOriginal: req.originalUrl,
    productionURL: getProductionURL(),
    ...(user && { user }),
  };

  const { httpResponse, redirectTo } = await renderPage(pageContextInit);
  const { statusCode, headers } = httpResponse || {};

  if (redirectTo) {
    return res.redirect(307, redirectTo);
  }
  if (!httpResponse) {
    return next();
  }

  res.status(statusCode);
  headers.forEach(([name, val]) => {
    res.setHeader(name, val);
  });
  httpResponse.pipe(res);
});
app.use('/', clientRouter);

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`LibreOne API started on port ${PORT}.`);
});

/**
 * Drains in-flight requests on shutdown.
 *
 * ECS sends SIGTERM when draining a task. Without an explicit listener Node takes the
 * default action and terminates abruptly, cutting off in-flight responses. Worse, when
 * the process is PID 1 the kernel delivers no signal at all unless a handler is
 * registered, so the container sits idle for the whole stop timeout and is then SIGKILLed.
 */
function shutdown(signal: NodeJS.Signals) {
  console.log(`Received ${signal}, closing HTTP server.`);
  server.close(() => {
    console.log('HTTP server closed.');
    process.exit(0);
  });
  // A stuck keep-alive connection must not hold the task open past the ECS grace period.
  setTimeout(() => {
    console.error('Drain timed out after 10s, forcing exit.');
    process.exit(1);
  }, 10_000).unref();
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => shutdown(signal));
}

export { server };

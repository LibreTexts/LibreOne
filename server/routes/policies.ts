import express from 'express';
import { PolicyController } from '@server/controllers/PolicyController';
import * as PolicyValidator from '@server/validators/policies';
import { catchInternal } from '@server/helpers';
import {
  ensureActorIsAPIUser,
  ensureAPIUserHasPermission,
  useLibreTextsCORS,
  validate,
  verifyAPIAuthentication,
} from '@server/middleware';

const policiesRouter = express.Router();
const controller = new PolicyController();
const adminRead = [verifyAPIAuthentication, ensureActorIsAPIUser, ensureAPIUserHasPermission(['policies:read'])];

policiesRouter.route('/admin/coverage').get(
  ...adminRead,
  catchInternal((req, res) => controller.getCoverage(req, res)),
);

policiesRouter.route('/admin/users/:uuid/acceptances').get(
  ...adminRead,
  validate(PolicyValidator.policyUserParamsSchema, 'params'),
  catchInternal((req, res) => controller.getUserAcceptances(req, res)),
);

policiesRouter.route('/admin/acceptances.csv').get(
  ...adminRead,
  validate(PolicyValidator.evidenceRangeQuerySchema, 'query'),
  catchInternal((req, res) => controller.exportAcceptances(req, res)),
);

policiesRouter.route('/admin/notifications.csv').get(
  ...adminRead,
  validate(PolicyValidator.evidenceRangeQuerySchema, 'query'),
  catchInternal((req, res) => controller.exportNotifications(req, res)),
);

policiesRouter.route('/admin/form-acknowledgements').post(
  verifyAPIAuthentication,
  ensureActorIsAPIUser,
  ensureAPIUserHasPermission(['policies:write']),
  validate(PolicyValidator.formAcknowledgementSchema, 'body'),
  catchInternal((req, res) => controller.recordFormAcknowledgement(req, res)),
);

policiesRouter.route('/current').get(
  useLibreTextsCORS,
  catchInternal((req, res) => controller.getCurrentPolicies(req, res)),
);

policiesRouter.route('/versions').get(
  useLibreTextsCORS,
  validate(PolicyValidator.policyVersionsQuerySchema, 'query'),
  catchInternal((req, res) => controller.getPolicyVersions(req, res)),
);

export { policiesRouter };

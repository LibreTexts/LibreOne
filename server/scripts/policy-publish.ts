import 'dotenv/config';
import { readFileSync } from 'fs';
import { parseArgs } from 'util';
import { sequelize } from '@server/models';
import { POLICY_DOCUMENT_TYPES, type PolicyDocumentType } from '@server/models/PolicyDocumentVersion';
import { publishVersion } from '@server/services/policies';

const USAGE = `Usage: npm run policy:publish -- \\
  --type <privacy_policy|terms_of_service> --label <version label> --file <path to HTML/Markdown> \\
  --url <public URL> --published <ISO date> --effective <ISO date> \\
  [--material] [--summary "<change summary>"] [--approval <reference>] [--by <operator>]`;

function parseDate(name: string, value: string | undefined): Date {
  const d = new Date(value ?? '');
  if (!value || Number.isNaN(d.getTime())) {
    throw new Error(`--${name} must be an ISO date`);
  }
  return d;
}

async function main() {
  const { values } = parseArgs({
    options: {
      type: { type: 'string' },
      label: { type: 'string' },
      file: { type: 'string' },
      url: { type: 'string' },
      published: { type: 'string' },
      effective: { type: 'string' },
      material: { type: 'boolean', default: false },
      summary: { type: 'string' },
      approval: { type: 'string' },
      by: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!POLICY_DOCUMENT_TYPES.includes(values.type as PolicyDocumentType)) {
    throw new Error('--type must be privacy_policy or terms_of_service');
  }
  if (!values.label || !values.file || !values.url) {
    throw new Error('--label, --file and --url are required');
  }

  const params = {
    documentType: values.type as PolicyDocumentType,
    versionLabel: values.label,
    content: readFileSync(values.file, 'utf8'),
    url: values.url,
    publishedAt: parseDate('published', values.published),
    effectiveAt: parseDate('effective', values.effective),
    requiresReacceptance: values.material ?? false,
    changeSummary: values.summary ?? null,
    approvalReference: values.approval ?? null,
    createdBy: values.by ?? null,
  };

  await sequelize.authenticate();
  const version = await publishVersion(params);
  console.log(`Published ${version.document_type} ${version.version_label} (id ${version.id}, sha256 ${version.content_sha256})`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    console.error(USAGE);
    process.exitCode = 1;
  })
  .finally(() => sequelize.close());

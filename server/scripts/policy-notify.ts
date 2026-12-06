import 'dotenv/config';
import { parseArgs } from 'util';
import { sequelize } from '@server/models';
import { MailController } from '@server/controllers/MailController';
import { sendReleaseNotice } from '@server/services/policyNotices';

const USAGE = `Usage: npm run policy:notify -- --versions <id,id> [--batch 10] [--delay-ms 1000]
Safe to re-run for the same --versions: users already notified for that release are skipped.`;

async function main() {
  const { values } = parseArgs({
    options: {
      versions: { type: 'string' },
      batch: { type: 'string', default: '10' },
      'delay-ms': { type: 'string', default: '1000' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const versionIds = (values.versions ?? '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  const batchSize = Number(values.batch);
  const delayMs = Number(values['delay-ms']);
  if (versionIds.length === 0 || !Number.isInteger(batchSize) || batchSize < 1 || !Number.isInteger(delayMs) || delayMs < 0) {
    throw new Error('--versions is required; --batch and --delay-ms must be non-negative integers');
  }

  await sequelize.authenticate();
  const mailer = new MailController();
  if (!mailer.isReady()) {
    throw new Error('Mail client is not configured');
  }
  try {
    const result = await sendReleaseNotice({ versionIds, mailer, batchSize, delayMs, log: console.log });
    console.log(`Done: ${JSON.stringify(result)}`);
  } finally {
    mailer.destroy();
  }
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    console.error(USAGE);
    process.exitCode = 1;
  })
  .finally(() => sequelize.close());

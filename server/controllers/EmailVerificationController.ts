import { Op, type Transaction } from 'sequelize';
import { EmailVerification } from '../models';
import { MailController } from './MailController';
import { emailTemplates } from '../emails/templates';
import { normalizeEmail } from '../helpers';

export class EmailVerificationController {
  static generateCode() {
    return Math.floor(Math.random() * (999999 - 100000 + 1)) + 100000;
  }

  public async createVerification(uuid: string, email: string, transaction?: Transaction) {
    const verifyExpiry = new Date();
    verifyExpiry.setDate(verifyExpiry.getDate() + 1);

    const verification = await EmailVerification.create({
      user_id: uuid,
      email: normalizeEmail(email),
      code: EmailVerificationController.generateCode(),
      expires_at: verifyExpiry,
    }, { transaction });
    return verification.get('code');
  }

  public async checkVerification(email: string, code: number) {
    const now = new Date();
    const foundVerification = await EmailVerification.findOne({
      where: {
        [Op.and]: [
          { email: normalizeEmail(email) },
          { code },
        ],
      },
    });
    if (!foundVerification || foundVerification.expires_at < now || foundVerification.code !== code) {
      return null;
    }

    const response = {
      uuid: foundVerification.get('user_id'),
      email: foundVerification.get('email'),
    };

    await foundVerification.destroy();
    return response;
  }

  public async sendEmailVerificationMessage(mailSender: MailController, email: string, code: number) {
    if (!mailSender || !mailSender.isReady()) {
      throw new Error('No mail sender available to issue email verification!');
    }

    const emailRes = await mailSender.send({
      destination: { to: [email] },
      ...emailTemplates.emailVerification({ code }),
    });

    return emailRes;
  }
}

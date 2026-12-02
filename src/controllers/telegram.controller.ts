import { Response } from "express";
import { T } from "../libs/types/common";
import Errors, { HttpCode, Message } from "../libs/types/Errors";
import { AdminRequest, ExtendedRequest } from "../libs/types/member";
import { alertScript } from "../libs/utils/alert";
import MemberModel from "../schema/Member.model";
import { AuthTokenType } from "../schema/AuthToken.model";
import AuthTokenService from "../models/AuthToken.service";
import { startLink, telegramEnabled } from "../telegram";

const tokens = new AuthTokenService();
const telegramController: T = {};

const unlink = (memberId: unknown) =>
  MemberModel.updateOne({ _id: memberId }, { $unset: { telegramChatId: 1, telegramLang: 1, telegramLinkedAt: 1 } }).exec();
const isLinked = async (memberId: unknown) => !!((await MemberModel.findById(memberId).select("+telegramChatId").lean().exec()) as any)?.telegramChatId;

/** Is the bot on, and is this account linked? */
telegramController.status = async (req: ExtendedRequest, res: Response) => {
  res.json({ enabled: telegramEnabled(), linked: telegramEnabled() ? await isLinked(req.member._id) : false });
};

/** A one-time t.me deep link (15 min) that links the Telegram chat to this account */
telegramController.link = async (req: ExtendedRequest, res: Response) => {
  try {
    if (!telegramEnabled()) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    const code = await tokens.issue(req.member._id, AuthTokenType.TELEGRAM_LINK);
    res.json({ url: await startLink(code) });
  } catch (err) {
    if (err instanceof Errors) res.status(err.code).json(err);
    else res.status(Errors.standard.code).json(Errors.standard);
  }
};

telegramController.unlink = async (req: ExtendedRequest, res: Response) => {
  await unlink(req.member._id);
  res.json({ linked: false });
};

/*********************** ADMIN (library) ***************************/

telegramController.adminLink = async (req: AdminRequest, res: Response) => {
  try {
    if (!telegramEnabled()) return res.send(alertScript("Telegram bot sozlanmagan (TELEGRAM_BOT_TOKEN yoʻq).", "/admin/system"));
    const code = await tokens.issue(req.session.member._id, AuthTokenType.TELEGRAM_LINK);
    res.redirect(await startLink(code));
  } catch {
    res.send(alertScript("Havolani yaratib boʻlmadi. Bir necha soniyadan keyin qayta urinib koʻring.", "/admin/system"));
  }
};

telegramController.adminUnlink = async (req: AdminRequest, res: Response) => {
  await unlink(req.session.member._id);
  res.redirect("/admin/system");
};

export { isLinked };
export default telegramController;

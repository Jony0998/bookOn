import { Response } from "express";
import { T } from "../libs/types/common";
import Errors, { HttpCode } from "../libs/types/Errors";
import { AdminRequest, ExtendedRequest } from "../libs/types/member";
import notifyService from "../models/Notify.service";
import { queueEnabled, queueStats, retryFailed } from "../queue";
import recommendationService from "../models/Recommendation.service";
import mongoose from "mongoose";
import { telegramEnabled } from "../telegram";
import { isLinked } from "./telegram.controller";

const notifyController: T = {};

const fail = (res: Response, err: unknown) => {
  if (err instanceof Errors) res.status(err.code).json(err);
  else res.status(Errors.standard.code).json(Errors.standard);
};

/** "Tell me when it's back" on a sold-out book (account email, or ?email for guests) */
notifyController.notifyMe = async (req: ExtendedRequest, res: Response) => {
  try {
    res.status(HttpCode.OK).json(await notifyService.subscribe(req.params.id, req.member ?? null, req.body));
  } catch (err) {
    fail(res, err);
  }
};

/** The browser cart of a signed-in reader, for the abandoned-cart reminder */
notifyController.saveCart = async (req: ExtendedRequest, res: Response) => {
  try {
    res.status(HttpCode.OK).json(await notifyService.saveCart(String(req.member._id), req.body));
  } catch (err) {
    fail(res, err);
  }
};

/*********************** ADMIN ***************************/

/** "Tizim" page: health of the database and the job queues */
notifyController.adminSystem = async (req: AdminRequest, res: Response) => {
  let queues = null;
  let queueError = "";
  try {
    queues = await queueStats();
  } catch (err: any) {
    queueError = err?.message || "Redis javob bermadi";
  }
  res.render("system", {
    admin: req.session.member,
    active: "system",
    db: mongoose.connection.readyState === 1,
    queueOn: queueEnabled(),
    queues,
    queueError,
    reco: recommendationService.lastRun,
    retried: req.query.retried === "1",
    tgOn: telegramEnabled(),
    tgLinked: telegramEnabled() ? await isLinked(req.session.member._id) : false,
  });
};

notifyController.adminRetry = async (req: AdminRequest, res: Response) => {
  try {
    const ok = await retryFailed(String(req.params.queue), String(req.params.id));
    res.redirect(`/admin/system${ok ? "?retried=1" : ""}`);
  } catch {
    res.redirect("/admin/system");
  }
};

export default notifyController;

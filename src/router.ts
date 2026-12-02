import express from "express";
const router = express.Router();
import memberController from "./controllers/member.controller";
import uploader from "./libs/utils/uploader";
import productController from "./controllers/product.controller";
import orderController from "./controllers/order.controller";
import articleController from "./controllers/article.controller";
import inquiryController from "./controllers/inquiry.controller";
import { accountLimiter, authLimiter } from "./libs/security";
import notifyController from "./controllers/notify.controller";
import telegramController from "./controllers/telegram.controller";

/** Root: redirect to admin panel */
router.get("/", (req, res) => res.redirect("/admin"));

/** Member **/

router.get("/member/library", memberController.getLibrary
)

router.post("/member/login", authLimiter, memberController.login);
router.post("/member/signup", accountLimiter, memberController.signup);
// Logout must work even when the token is expired or missing
router.post("/member/logout", memberController.logout);
router.post("/member/verify-email", authLimiter, memberController.verifyEmail);
router.post("/member/resend-verification", accountLimiter, memberController.verifyAuth, memberController.resendVerification);
router.post("/member/forgot-password", accountLimiter, memberController.forgotPassword);
router.post("/member/reset-password", authLimiter, memberController.resetPassword);
router.post("/member/change-password", authLimiter, memberController.verifyAuth, memberController.changePassword);
router.get(
  "/member/detail",
  memberController.verifyAuth,
  memberController.getMemberDetail
);

router.post(
  "/member/update",
  memberController.verifyAuth,
  uploader("members").single("memberImage"),
  memberController.updateMember
);

router.get("/member/top-users", memberController.getTopUsers);
// Telegram link (before /member/:memberId, which would swallow "telegram")
router.get("/member/telegram", memberController.verifyAuth, telegramController.status);
router.post("/member/telegram/link", memberController.verifyAuth, telegramController.link);
router.delete("/member/telegram", memberController.verifyAuth, telegramController.unlink);
router.get("/member/:memberId", memberController.getMemberPublic);

/** Product **/

router.get("/product/all", productController.getProducts);
router.get("/product/suggest", productController.suggest);
router.get("/product/recommended", memberController.retrieveAuth, productController.getRecommended);
router.get("/product/:id/similar", productController.getSimilar);
router.post("/product/:id/notify-me", accountLimiter, memberController.retrieveAuth, notifyController.notifyMe);
router.put("/member/cart", memberController.verifyAuth, notifyController.saveCart);
router.get("/product/like-check", memberController.retrieveAuth, productController.checkUserLiked);
router.get("/product/liked", memberController.verifyAuth, productController.getLikedProducts);
router.post(
  "/product/like",
  memberController.verifyAuth,
  productController.likeProduct
);
router.get(
  "/product/:id",
  memberController.retrieveAuth,
  productController.getProduct
);


/** Article (news / blog) **/

router.get("/article/all", articleController.getArticles);
router.get("/article/tags", articleController.getTags);
router.get("/article/:slug", articleController.getArticle);
// link previews for bots (nginx rewrites /news/:slug here for them)
router.get("/og/news/:slug", articleController.ogArticle);

/** Reception (reader questions to the library) **/

router.post("/inquiry/create", memberController.retrieveAuth, inquiryController.create);
router.get("/inquiry/mine", memberController.verifyAuth, inquiryController.getMine);
router.get("/inquiry/unread", memberController.verifyAuth, inquiryController.unread);
router.get("/inquiry/:id", memberController.retrieveAuth, inquiryController.getOne);
router.post("/inquiry/:id/reply", memberController.retrieveAuth, inquiryController.reply);

/** Order **/

router.post(
  "/order/create",
   memberController.verifyAuth,
   orderController.createOrder
);

router.get(
  "/order/all",
   memberController.verifyAuth,
   orderController.getMyOrders
);

router.post(
  "/order/update",
   memberController.verifyAuth,
   orderController.updateOrder
  );

export default router;

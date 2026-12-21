import {getOwnerPaymentMethodController,actOwnerPaymentMethodController} from "../controllers/ownerPaymentMethodController.js";
import { Router } from "express";
import { startOwnerPixCheckoutController, getOwnerCurrentPixPaymentController, getOwnerPixAvailabilityController, cancelOwnerInitialPixCheckoutController } from "../controllers/ownerPixBillingController.js";
import { adminManualChargesRouter } from "./adminManualChargesRoutes.js";

import { authMiddleware } from "../config/jwt.js";
import { requireRole } from "../middlewares/requireRole.js";
import { requirePaidOwnerAccess } from "../middlewares/requirePaidOwnerAccess.js";
import { requirePlanCreationLimit } from "../middlewares/requirePlanCreationLimit.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import { asyncHandler } from "../utils/asyncHandler.js";

import multer from "multer";

import { handleAsaasWebhook } from "../controllers/asaasWebhookController.js";

import {
  createProductBodySchema,
  updateProductBodySchema,
  listProductsQuerySchema,
} from "../validations/productValidation.js";

import {
  createBannerBodySchema,
  updateBannerBodySchema,
} from "../validations/bannerValidation.js";

import {
  createCategoryBodySchema,
  updateCategoryBodySchema,
} from "../validations/categoryValidation.js";

import { loginBodySchema } from "../validations/authValidation.js";

import {
  uuidParamSchema,
  restaurantIdQuerySchema,
  optionalRestaurantIdQuerySchema,
} from "../validations/commonValidation.js";

import {
  changePasswordBodySchema,
  confirmEmailChangeBodySchema,
  confirmEmailVerificationBodySchema,
  forgotPasswordBodySchema,
  requestEmailChangeBodySchema,
  resetPasswordBodySchema,
  updateMeBodySchema,
} from "../validations/accountValidation.js";

import {
  listMyBillingPaymentsController,
  listOwnerAvailablePlansController,
  getOwnerPendingCheckoutController,
  cancelOwnerPendingCheckoutController,
  getOwnerCurrentSubscriptionController,
} from "../controllers/ownerBillingController.js";

import {
  createUserBodySchema,
  updateUserBodySchema,
} from "../validations/userValidation.js";

import {
  createPlanBodySchema,
  updatePlanBodySchema,
} from "../validations/planValidation.js";

import {
  createRestaurantBodySchema,
  updateRestaurantBodySchema,
} from "../validations/restaurantValidation.js";


import {
  registerPublic,
  resendPublicCode,
  verifyPublicEmail,
} from "../controllers/publicRegistrationController.js";

import {
  createAsaasCheckoutController,
} from "../controllers/asaasCheckoutController.js";

import {
  createAsaasCheckoutBodySchema,
} from "../validations/asaasCheckoutValidation.js";

import {
  publicRegisterBodySchema,
  publicVerifyEmailBodySchema,
  publicResendCodeBodySchema,
} from "../validations/publicRegistrationValidation.js";

import {
  publicRegisterLimiter,
  publicVerifyEmailLimiter,
  publicResendCodeLimiter,
} from "../middlewares/publicRegistrationRateLimit.js";

import {
  subscriptionIdParamsSchema,
  subscriptionOwnerUserIdParamsSchema,
  subscriptionRestaurantIdParamsSchema,
} from "../validations/subscriptionValidation.js";

import {
  paymentIdParamsSchema,
  paymentOwnerUserIdParamsSchema,
  paymentRestaurantIdParamsSchema,
  paymentSubscriptionIdParamsSchema,
} from "../validations/paymentValidation.js";

import {
  changePasswordController,
  confirmEmailChangeController,
  confirmEmailVerificationController,
  forgotPasswordController,
  requestEmailChangeController,
  requestEmailVerificationController,
  resetPasswordController,
} from "../controllers/accountController.js";

import {
  activate as userActivate,
  destroy as userDestroy,
  disable as userDisable,
  index as userIndex,
  login,
  logout,
  me,
  updateMe,
  show as userShow,
  store as userStore,
  update as userUpdate,
} from "../controllers/userController.js";

import {
  uploadImageController,
  uploadVideoController,
} from "../controllers/uploadController.js";

import {
  index as restaurantIndex,
  show as restaurantShow,
  store as restaurantStore,
  update as restaurantUpdate,
  block as restaurantBlock,
  activate as restaurantActivate,
  destroy as restaurantDestroy,
} from "../controllers/restaurantController.js";

import {
  index as planIndex,
  show as planShow,
  store as planStore,
  update as planUpdate,
  disable as planDisable,
  destroy as planDestroy,
} from "../controllers/planController.js";

import {
  getSubscriptionByIdController,
  getSubscriptionByOwnerUserIdController,
  getSubscriptionByRestaurantIdController,
  listSubscriptionsController,
} from "../controllers/subscriptionController.js";

import {
  getPaymentByIdController,
  getPaymentsByOwnerUserIdController,
  getPaymentsByRestaurantIdController,
  getPaymentsBySubscriptionIdController,
  listPaymentsController,
} from "../controllers/paymentController.js";

import { CategoryController } from "../controllers/categoryController.js";
import { ProductController } from "../controllers/productController.js";
import { BannerController } from "../controllers/bannerController.js";
import { DashboardController } from "../controllers/dashboardController.js";
import { PublicMenuController } from "../controllers/publicMenuController.js";

const router = Router();

const imageUpload = multer({
  storage: multer.memoryStorage(),

  limits: {
    fileSize: 30 * 1024 * 1024,
  },

  fileFilter: (_req, file, callback) => {
    if (!file.mimetype.startsWith("image/")) {
      callback(
        new Error(
          "Arquivo inválido. Envie apenas imagens.",
        ),
      );

      return;
    }

    callback(null, true);
  },
});
const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
  },
  fileFilter: (_req, file, callback) => {
    if (!file.mimetype.startsWith("video/")) {
      callback(new Error("Arquivo inválido. Envie apenas vídeos."));
      return;
    }

    callback(null, true);
  },
});

const categoryController = new CategoryController();
const productController = new ProductController();
const bannerController = new BannerController();
const dashboardController = new DashboardController();
const publicMenuController = new PublicMenuController();

/* =========================
   UPLOADS - MASTER + OWNER
========================= */

router.post(
  "/uploads/image",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  imageUpload.single("image"),
  uploadImageController,
);

router.post(
  "/uploads/video",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  videoUpload.single("video"),
  uploadVideoController,
);
/* =========================
   AUTH
========================= */


/* =========================
   CADASTRO PÚBLICO - SERVIU
========================= */

router.post(
  "/auth/register",
  publicRegisterLimiter,
  validateRequest({
    body: publicRegisterBodySchema,
  }),
  asyncHandler(registerPublic),
);

router.post(
  "/auth/verify-email",
  publicVerifyEmailLimiter,
  validateRequest({
    body: publicVerifyEmailBodySchema,
  }),
  asyncHandler(verifyPublicEmail),
);

router.post(
  "/auth/resend-code",
  publicResendCodeLimiter,
  validateRequest({
    body: publicResendCodeBodySchema,
  }),
  asyncHandler(resendPublicCode),
);


router.post(
  "/login",
  validateRequest({
    body: loginBodySchema,
  }),
  asyncHandler(login),
);

/* =========================
   PUBLIC MENU
========================= */

router.get(
  "/public/menu/id/:id",
  validateRequest({ params: uuidParamSchema }),
  asyncHandler((req, res) => publicMenuController.showById(req, res)),
);



/* =========================
   ASAAS WEBHOOK
========================= */



router.post("/webhooks/asaas", asyncHandler(handleAsaasWebhook));

/* =========================
   COBRANÇAS MANUAIS - MASTER
========================= */

router.get(
  "/billing/my-payments",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(listMyBillingPaymentsController),
);

router.use(
  "/admin/manual-charges",
  authMiddleware,
  requireRole("MASTER"),
  adminManualChargesRouter,
);




/* =========================
   ASAAS CHECKOUT - RESTAURANT OWNER
========================= */

router.get(
  "/billing/available-plans",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(listOwnerAvailablePlansController),
);

router.get(
  "/billing/my-subscription",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(getOwnerCurrentSubscriptionController),
);

router.get(
  "/billing/pending-checkout",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(getOwnerPendingCheckoutController),
);

router.post(
  "/billing/pending-checkout/cancel",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(cancelOwnerPendingCheckoutController),
);

router.post(
  "/billing/pix/checkout",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(startOwnerPixCheckoutController),
);

router.get(
  "/billing/payment-method",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(getOwnerPaymentMethodController),
);

router.post(
  "/billing/payment-method",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(actOwnerPaymentMethodController),
);

router.get(
  "/billing/pix/availability",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(getOwnerPixAvailabilityController),
);

router.get(
  "/billing/pix/current",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(getOwnerCurrentPixPaymentController),
);

router.post(
  "/billing/pix/cancel",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  asyncHandler(cancelOwnerInitialPixCheckoutController),
);

router.post(
  "/billing/checkout",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  validateRequest({
    body: createAsaasCheckoutBodySchema,
  }),
  asyncHandler(createAsaasCheckoutController),
);


/* =========================
   USERS - MASTER
========================= */

router.get(
  "/users",
  authMiddleware,
  requireRole("MASTER"),
  asyncHandler(userIndex),
);

router.get(
  "/users/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(userShow),
);

router.post(
  "/users",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    body: createUserBodySchema,
  }),
  asyncHandler(userStore),
);

router.patch(
  "/users/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
    body: updateUserBodySchema,
  }),
  asyncHandler(userUpdate),
);

router.patch(
  "/users/:id/activate",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(userActivate),
);

router.patch(
  "/users/:id/disable",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(userDisable),
);

router.delete(
  "/users/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(userDestroy),
);

/* =========================
   AUTHENTICATED ACCOUNT
========================= */

router.post(
  "/logout",
  authMiddleware,
  asyncHandler(logout),
);

router.get(
  "/me",
  authMiddleware,
  asyncHandler(me),
);

router.patch(
  "/me",
  authMiddleware,
  validateRequest({
    body: updateMeBodySchema,
  }),
  asyncHandler(updateMe),
);


/* =========================
   ACCOUNT SECURITY
========================= */

router.post(
  "/me/password",
  authMiddleware,
  validateRequest({
    body: changePasswordBodySchema,
  }),
  asyncHandler(changePasswordController),
);

router.post(
  "/me/email-verification/request",
  authMiddleware,
  asyncHandler(requestEmailVerificationController),
);

router.post(
  "/me/email-verification/confirm",
  authMiddleware,
  validateRequest({
    body: confirmEmailVerificationBodySchema,
  }),
  asyncHandler(confirmEmailVerificationController),
);

router.post(
  "/me/email/change/request",
  authMiddleware,
  validateRequest({
    body: requestEmailChangeBodySchema,
  }),
  asyncHandler(requestEmailChangeController),
);

router.post(
  "/me/email/change/confirm",
  authMiddleware,
  validateRequest({
    body: confirmEmailChangeBodySchema,
  }),
  asyncHandler(confirmEmailChangeController),
);


/* =========================
   PASSWORD RECOVERY - PUBLIC
========================= */

router.post(
  "/forgot-password",
  validateRequest({
    body: forgotPasswordBodySchema,
  }),
  asyncHandler(forgotPasswordController),
);

router.post(
  "/reset-password",
  validateRequest({
    body: resetPasswordBodySchema,
  }),
  asyncHandler(resetPasswordController),
);

/* =========================
   RESTAURANTS - MASTER + OWNER
========================= */

router.get(
  "/restaurants",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  asyncHandler(restaurantIndex),
);

router.get(
  "/restaurants/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(restaurantShow),
);

router.post(
  "/restaurants",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePlanCreationLimit("restaurant"),
  validateRequest({
    body: createRestaurantBodySchema,
  }),
  asyncHandler(restaurantStore),
);

router.patch(
  "/restaurants/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  validateRequest({
    params: uuidParamSchema,
    body: updateRestaurantBodySchema,
  }),
  asyncHandler(restaurantUpdate),
);

router.patch(
  "/restaurants/:id/block",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(restaurantBlock),
);

router.patch(
  "/restaurants/:id/activate",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(restaurantActivate),
);

router.delete(
  "/restaurants/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(restaurantDestroy),
);

/* =========================
   PLANS - MASTER
========================= */

router.get(
  "/plans",
  authMiddleware,
  requireRole("MASTER"),
  asyncHandler(planIndex),
);

router.get(
  "/plans/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(planShow),
);

router.post(
  "/plans",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    body: createPlanBodySchema,
  }),
  asyncHandler(planStore),
);

router.patch(
  "/plans/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
    body: updatePlanBodySchema,
  }),
  asyncHandler(planUpdate),
);

router.patch(
  "/plans/:id/disable",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(planDisable),
);

router.delete(
  "/plans/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler(planDestroy),
);

/* =========================
   SUBSCRIPTIONS - MASTER (CONSULTA SOMENTE)
========================= */

router.get(
  "/subscriptions/owner/:owner_user_id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: subscriptionOwnerUserIdParamsSchema,
  }),
  getSubscriptionByOwnerUserIdController,
);

router.get(
  "/subscriptions",
  authMiddleware,
  requireRole("MASTER"),
  listSubscriptionsController,
);

router.get(
  "/subscriptions/restaurant/:restaurant_id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: subscriptionRestaurantIdParamsSchema,
  }),
  getSubscriptionByRestaurantIdController,
);

router.get(
  "/subscriptions/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: subscriptionIdParamsSchema,
  }),
  getSubscriptionByIdController,
);

/* =========================
   PAYMENTS - MASTER (HISTORICO SOMENTE)
========================= */

router.get(
  "/payments/owner/:owner_user_id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: paymentOwnerUserIdParamsSchema,
  }),
  getPaymentsByOwnerUserIdController,
);

router.get(
  "/payments",
  authMiddleware,
  requireRole("MASTER"),
  listPaymentsController,
);

router.get(
  "/payments/restaurant/:restaurant_id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: paymentRestaurantIdParamsSchema,
  }),
  getPaymentsByRestaurantIdController,
);

router.get(
  "/payments/subscription/:subscription_id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: paymentSubscriptionIdParamsSchema,
  }),
  getPaymentsBySubscriptionIdController,
);

router.get(
  "/payments/:id",
  authMiddleware,
  requireRole("MASTER"),
  validateRequest({
    params: paymentIdParamsSchema,
  }),
  getPaymentByIdController,
);

/* =========================
   CATEGORIES - MASTER + OWNER
========================= */

router.post(
  "/categories",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  requirePlanCreationLimit("category"),
  validateRequest({
    body: createCategoryBodySchema,
  }),
  asyncHandler((req, res) => categoryController.create(req, res)),
);

router.get(
  "/categories",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    query: optionalRestaurantIdQuerySchema,
  }),
  asyncHandler((req, res) => categoryController.findAll(req, res)),
);

router.get(
  "/categories/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => categoryController.findById(req, res)),
);

router.patch(
  "/categories/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
    body: updateCategoryBodySchema,
  }),
  asyncHandler((req, res) => categoryController.update(req, res)),
);

router.patch(
  "/categories/:id/activate",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => categoryController.activate(req, res)),
);

router.patch(
  "/categories/:id/disable",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => categoryController.disable(req, res)),
);

router.delete(
  "/categories/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => categoryController.delete(req, res)),
);

/* =========================
   PRODUCTS - MASTER + OWNER
========================= */

router.post(
  "/products",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  requirePlanCreationLimit("product"),
  validateRequest({
    body: createProductBodySchema,
  }),
  asyncHandler((req, res) => productController.create(req, res)),
);

router.get(
  "/products",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    query: listProductsQuerySchema,
  }),
  asyncHandler((req, res) => productController.findAll(req, res)),
);

router.get(
  "/products/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => productController.findById(req, res)),
);

router.patch(
  "/products/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
    body: updateProductBodySchema,
  }),
  asyncHandler((req, res) => productController.update(req, res)),
);

router.patch(
  "/products/:id/activate",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => productController.activate(req, res)),
);

router.patch(
  "/products/:id/disable",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => productController.disable(req, res)),
);

router.delete(
  "/products/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => productController.delete(req, res)),
);

/* =========================
   BANNERS - MASTER + OWNER
========================= */

router.post(
  "/banners",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    body: createBannerBodySchema,
  }),
  asyncHandler((req, res) => bannerController.create(req, res)),
);

router.get(
  "/banners",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    query: optionalRestaurantIdQuerySchema,
  }),
  asyncHandler((req, res) => bannerController.findAll(req, res)),
);

router.get(
  "/banners/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => bannerController.findById(req, res)),
);

router.patch(
  "/banners/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
    body: updateBannerBodySchema,
  }),
  asyncHandler((req, res) => bannerController.update(req, res)),
);

router.patch(
  "/banners/:id/activate",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => bannerController.activate(req, res)),
);

router.patch(
  "/banners/:id/disable",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => bannerController.disable(req, res)),
);

router.delete(
  "/banners/:id",
  authMiddleware,
  requireRole("MASTER", "RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    params: uuidParamSchema,
  }),
  asyncHandler((req, res) => bannerController.delete(req, res)),
);

/* =========================
   DASHBOARD - RESTAURANT OWNER
========================= */

router.get(
  "/dashboard",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    query: restaurantIdQuerySchema,
  }),
  asyncHandler((req, res) => dashboardController.getStats(req, res)),
);

router.get(
  "/dashboard/recent-products",
  authMiddleware,
  requireRole("RESTAURANT_OWNER"),
  requirePaidOwnerAccess,
  validateRequest({
    query: restaurantIdQuerySchema,
  }),
  asyncHandler((req, res) => dashboardController.getRecentProducts(req, res)),
);

export default router;

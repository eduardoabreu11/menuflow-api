import "dotenv/config";

import "./database/database.js";

import { app } from "./app.js";

import { startBillingReceiptEmails } from "./cron/billingReceiptEmails.js";
import { startAsaasProductionAccessReview } from "./cron/asaasProductionAccessReview.js";

import {
  startPublicRegistrationCleanup,
} from "./cron/publicRegistrationCleanup.js";

import {
  startAsaasWebhookRecovery,
} from "./cron/asaasWebhookRecovery.js";

const port = process.env.PORT || 3333;

app.listen(port, () => {
  console.log(`🚀 Serviu API rodando na porta ${port}`);

  // Mantém a limpeza de cadastros não confirmados.
  startPublicRegistrationCleanup();
  startAsaasWebhookRecovery();
  startAsaasProductionAccessReview();
  startBillingReceiptEmails();
});
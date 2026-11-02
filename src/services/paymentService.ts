import { AppError } from "../utils/AppError.js";

import { findRestaurantById } from "../repositories/restaurantRepository.js";
import { findSubscriptionById } from "../repositories/subscriptionRepository.js";

import {
  findPaymentById,
  findPaymentsByOwnerUserId,
  findPaymentsByRestaurantId,
  findPaymentsBySubscriptionId,
  listPayments,
} from "../repositories/paymentRepository.js";

/** Lista o histórico das mensalidades, sem criar ou alterar cobranças. */
export async function listPaymentsService() {
  return listPayments();
}

/** Obtém uma mensalidade pelo ID. */
export async function getPaymentByIdService(id: string) {
  const payment = await findPaymentById(id);

  if (!payment) {
    throw new AppError("Fatura não encontrada", 404);
  }

  return payment;
}

/** Obtém o histórico de mensalidades de um restaurante existente. */
export async function getPaymentsByRestaurantIdService(restaurantId: string) {
  const restaurant = await findRestaurantById(restaurantId);

  if (!restaurant) {
    throw new AppError("Restaurante não encontrado", 404);
  }

  return findPaymentsByRestaurantId(restaurantId);
}

/** Obtém o histórico de mensalidades de um proprietário. */
export async function getPaymentsByOwnerUserIdService(ownerUserId: string) {
  return findPaymentsByOwnerUserId(ownerUserId);
}

/** Obtém o histórico de mensalidades de uma assinatura existente. */
export async function getPaymentsBySubscriptionIdService(
  subscriptionId: string,
) {
  const subscription = await findSubscriptionById(subscriptionId);

  if (!subscription) {
    throw new AppError("Assinatura não encontrada", 404);
  }

  return findPaymentsBySubscriptionId(subscriptionId);
}

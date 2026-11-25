import { pool } from "../../database/database.js";
import { AppError } from "../../utils/AppError.js";
import { asaasConfig } from "../../config/asaas.js";
import { asaasRequest } from "./asaasClient.js";

/**
 * Cancela uma jornada de checkout, NÃO uma assinatura existente.
 * O status local só é alterado após confirmação de cancelamento pelo Asaas.
 * CHECKOUT_CANCELED continua sendo conciliado pelo webhook existente.
 */
export async function cancelPendingOwnerCheckoutService(ownerId: string) {
  if (asaasConfig.environment !== "sandbox") {
    throw new AppError("Cancelamento de checkout habilitado somente no Sandbox nesta etapa", 503);
  }
  const r = await pool.query<{
    id:string; asaas_checkout_id:string|null; status:string
  }>(`
    SELECT c.id, c.asaas_checkout_id, c.status
    FROM asaas_checkout_sessions c
    WHERE c.owner_user_id = $1 AND c.status = 'PENDING'
    ORDER BY c.created_at DESC LIMIT 1
  `, [ownerId]);
  const session = r.rows[0];
  if (!session) throw new AppError("Nenhum checkout pendente para cancelar", 404);
  if (!session.asaas_checkout_id) throw new AppError("Checkout sem identificação do Asaas; solicite conciliação", 409);

  // Se o evento de pagamento já criou a assinatura, não cancelar pela interface.
  const subscription = await pool.query(`
    SELECT 1 FROM subscriptions
    WHERE owner_user_id = $1 AND status <> 'CANCELED' LIMIT 1
  `, [ownerId]);
  if (subscription.rowCount) throw new AppError("Já existe assinatura; não é possível cancelar apenas o checkout", 409);

  // Não marque CANCELED no banco antes desta chamada; timeout é resultado incerto.
  await asaasRequest<unknown>(`/checkouts/${encodeURIComponent(session.asaas_checkout_id)}/cancel`, {
    method: "POST",
  });

  const updated = await pool.query(`
    UPDATE asaas_checkout_sessions
    SET status = 'CANCELED', updated_at = NOW()
    WHERE id = $1 AND owner_user_id = $2 AND status = 'PENDING'
    RETURNING id
  `, [session.id, ownerId]);
  if (!updated.rowCount) {
    const current = await pool.query<{status:string}>(
      `SELECT status FROM asaas_checkout_sessions WHERE id = $1 AND owner_user_id = $2`,
      [session.id, ownerId],
    );
    if (current.rows[0]?.status !== "CANCELED") {
      throw new AppError("Asaas aceitou cancelamento, mas o estado local exige conciliação", 409);
    }
  }
  return { canceled: true, session_id: session.id };
}

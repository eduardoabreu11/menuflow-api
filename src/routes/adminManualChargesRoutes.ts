
import { Router, type Request } from "express";
import { pool } from "../database/database.js";

import {
  ManualChargeSyncError,
  syncAdminAsaasManualChargeById,
} from "../services/asaas/asaasManualChargeSyncService.js";

export const adminManualChargesRouter = Router();

type AdminRequest = Request & {
  user?: {
    id: string;
    role?: string;
  };
};

type Charge = {
  id: string;
  restaurant_id: string;
  created_by_user_id: string;
  description: string;
  amount: string;
  due_date: string;
  provider: "LOCAL" | "ASAAS";
  status: string;
  asaas_payment_id: string | null;
  asaas_invoice_url: string | null;
  payment_method: string | null;
  paid_at: Date | null;
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validDate(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const date = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

function validAmount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0.01 &&
    value <= 100000 &&
    Math.abs(Math.round(value * 100) - value * 100) < 0.0000001
  );
}

function sameCharge(
  charge: Charge,
  input: {
    adminId: string;
    restaurantId: string;
    description: string;
    amount: number;
    dueDate: string;
    provider: "LOCAL" | "ASAAS";
  },
) {
  return (
    charge.created_by_user_id === input.adminId &&
    charge.restaurant_id === input.restaurantId &&
    charge.description === input.description &&
    Number(charge.amount) === input.amount &&
    charge.due_date.slice(0, 10) === input.dueDate &&
    charge.provider === input.provider
  );
}

// Este router deve ser montado após o middleware JWT.
// Confere também o perfil MASTER em cada requisição.
adminManualChargesRouter.use((req, res, next) => {
  const user = (req as AdminRequest).user;

  if (!user?.id) {
    return res.status(401).json({
      error: "Autenticação necessária",
    });
  }

  if (user.role !== "MASTER") {
    return res.status(403).json({
      error: "Acesso permitido somente ao administrador",
    });
  }

  next();
});

/* ======================================================
   LISTAR COBRANÇAS MANUAIS
====================================================== */

adminManualChargesRouter.get("/", async (req, res) => {
  try {
    const restaurantId = req.query.restaurant_id;

    if (
      restaurantId !== undefined &&
      (
        typeof restaurantId !== "string" ||
        !UUID_REGEX.test(restaurantId)
      )
    ) {
      return res.status(400).json({
        error: "restaurant_id inválido",
      });
    }

    const result = await pool.query(
      `
      SELECT
        c.*,
        r.name AS restaurant_name
      FROM admin_manual_charges c
      JOIN restaurants r ON r.id = c.restaurant_id
      WHERE ($1::uuid IS NULL OR c.restaurant_id = $1)
      ORDER BY c.created_at DESC
      LIMIT 100
      `,
      [restaurantId ?? null],
    );

    return res.status(200).json(result.rows);
  } catch (error) {
    console.error("[MANUAL CHARGES] Listagem:", error);

    return res.status(500).json({
      error: "Erro ao listar cobranças",
    });
  }
});

/* ======================================================
   CRIAR COBRANÇA LOCAL OU NO ASAAS
====================================================== */

adminManualChargesRouter.post("/", async (req, res) => {
  const adminId = (req as AdminRequest).user!.id;

  const {
    request_id,
    restaurant_id,
    description,
    amount,
    due_date,
    provider,
  } = req.body ?? {};

  if (
    typeof request_id !== "string" ||
    !UUID_REGEX.test(request_id) ||
    typeof restaurant_id !== "string" ||
    !UUID_REGEX.test(restaurant_id) ||
    typeof description !== "string" ||
    !description.trim() ||
    description.trim().length > 500 ||
    !validAmount(amount) ||
    !validDate(due_date) ||
    !["LOCAL", "ASAAS"].includes(provider)
  ) {
    return res.status(400).json({
      error:
        "Informe request_id, restaurante, descrição, valor, vencimento e provider válidos",
    });
  }

  const cleanDescription = description.trim();

  // Nesta etapa, cobranças Asaas somente no Sandbox.
  if (
    provider === "ASAAS" &&
    process.env.ASAAS_ENV !== "sandbox"
  ) {
    return res.status(403).json({
      error:
        "Criação de cobrança Asaas habilitada somente no Sandbox",
    });
  }

  if (
    provider === "ASAAS" &&
    due_date < new Date().toISOString().slice(0, 10)
  ) {
    return res.status(400).json({
      error: "Vencimento Asaas não pode estar no passado",
    });
  }

  try {
    const restaurantResult = await pool.query<{
      id: string;
      customer_id: string | null;
    }>(
      `
      SELECT
        r.id,
        (
          SELECT c.asaas_customer_id
          FROM asaas_checkout_sessions c
          WHERE c.restaurant_id = r.id
            AND c.owner_user_id = r.owner_user_id
            AND c.status = 'PAID'
            AND c.asaas_customer_id IS NOT NULL
          ORDER BY c.created_at DESC
          LIMIT 1
        ) AS customer_id
      FROM restaurants r
      WHERE r.id = $1
      `,
      [restaurant_id],
    );

    const restaurant = restaurantResult.rows[0];

    if (!restaurant) {
      return res.status(404).json({
        error: "Restaurante não encontrado",
      });
    }

    if (provider === "ASAAS" && !restaurant.customer_id) {
      return res.status(409).json({
        error:
          "Restaurante ainda não possui cliente Asaas vinculado",
      });
    }

    // request_id evita repetir a mesma cobrança.
    const inserted = await pool.query<Charge>(
      `
      INSERT INTO admin_manual_charges (
        id,
        restaurant_id,
        created_by_user_id,
        description,
        amount,
        due_date,
        provider,
        status
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7::varchar(20),
        CASE
          WHEN $7::varchar(20) = 'ASAAS' THEN 'CREATING'
          ELSE 'PENDING'
        END
      )
      ON CONFLICT (id) DO NOTHING
      RETURNING *
      `,
      [
        request_id,
        restaurant_id,
        adminId,
        cleanDescription,
        amount,
        due_date,
        provider,
      ],
    );

    let charge = inserted.rows[0];

    if (!charge) {
      const existing = await pool.query<Charge>(
        `
        SELECT *
        FROM admin_manual_charges
        WHERE id = $1
        `,
        [request_id],
      );

      charge = existing.rows[0];

      if (
        !charge ||
        !sameCharge(charge, {
          adminId,
          restaurantId: restaurant_id,
          description: cleanDescription,
          amount,
          dueDate: due_date,
          provider,
        })
      ) {
        return res.status(409).json({
          error: "request_id já utilizado em outra cobrança",
        });
      }

      return res.status(200).json({
        charge,
        reused: true,
      });
    }

    // LOCAL: registrar apenas no banco Serviu.
    if (provider === "LOCAL") {
      return res.status(201).json({
        charge,
        reused: false,
      });
    }

    // ASAAS: cobrança avulsa, sem recorrência.
    const apiKey = process.env.ASAAS_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        error: "ASAAS_API_KEY não configurada",
        charge_id: charge.id,
        pending_reconciliation: true,
      });
    }

    try {
      const response = await fetch(
        "https://api-sandbox.asaas.com/v3/payments",
        {
          method: "POST",
          headers: {
            access_token: apiKey,
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": "Serviu API",
          },
          body: JSON.stringify({
            customer: restaurant.customer_id,
            billingType: "UNDEFINED",
            value: amount,
            dueDate: due_date,
            description: cleanDescription,
            externalReference: charge.id,
          }),
          signal: AbortSignal.timeout(15000),
        },
      );

      if (!response.ok) {
        throw new Error(
          `Asaas retornou HTTP ${response.status}`,
        );
      }

      const gateway = (await response.json()) as {
        id?: string;
        invoiceUrl?: string | null;
      };

      if (
        !gateway.id ||
        !/^pay_[A-Za-z0-9]+$/.test(gateway.id)
      ) {
        throw new Error("Resposta de cobrança inválida");
      }

      const updated = await pool.query<Charge>(
        `
        UPDATE admin_manual_charges
        SET
          status = CASE
            WHEN status = 'CREATING' THEN 'PENDING'
            ELSE status
          END,
          asaas_payment_id = COALESCE(
            asaas_payment_id,
            $2
          ),
          asaas_invoice_url = $3,
          updated_at = NOW()
        WHERE id = $1
          AND provider = 'ASAAS'
          AND (
            asaas_payment_id IS NULL
            OR asaas_payment_id = $2
          )
        RETURNING *
        `,
        [
          charge.id,
          gateway.id,
          gateway.invoiceUrl ?? null,
        ],
      );

      if (!updated.rows[0]) {
        throw new Error(
          "Cobrança criada no Asaas, mas não atualizada localmente",
        );
      }

      return res.status(201).json({
        charge: updated.rows[0],
        reused: false,
      });
    } catch (error) {
      console.error(
        "[MANUAL CHARGES] Criação Asaas:",
        error,
      );

      // Não repetir automaticamente chamadas ao Asaas.
      return res.status(502).json({
        error:
          "Não foi possível confirmar a criação no Asaas. Consulte a cobrança antes de tentar novamente.",
        charge_id: charge.id,
        pending_reconciliation: true,
      });
    }
  } catch (error) {
    console.error("[MANUAL CHARGES] Criação:", error);

    return res.status(500).json({
      error: "Erro ao criar cobrança",
    });
  }
});

/* ======================================================
   SINCRONIZAR COBRANÇA AVULSA COM O ASAAS
====================================================== */

adminManualChargesRouter.post("/:id/sync", async (req, res) => {
  const id = req.params.id;

  if (typeof id !== "string" || !UUID_REGEX.test(id)) {
    return res.status(400).json({
      error: "ID inválido",
    });
  }

  try {
    const result = await syncAdminAsaasManualChargeById(id);

    return res
      .status(result.requiresReview ? 409 : 200)
      .json(result);
  } catch (error) {
    if (error instanceof ManualChargeSyncError) {
      return res.status(error.httpStatus).json({
        error: error.message,
      });
    }

    console.error(
      "[MANUAL CHARGES] Sincronização Asaas:",
      error,
    );

    return res.status(502).json({
      error: "Falha na sincronização da cobrança com o Asaas",
    });
  }
});

/* ======================================================
   MARCAR COBRANÇA LOCAL COMO PAGA
====================================================== */

adminManualChargesRouter.post(
  "/:id/mark-paid",
  async (req, res) => {
    const adminId = (req as AdminRequest).user!.id;

    const chargeId = req.params.id;
    const paymentMethod = req.body?.payment_method;

    if (
      typeof chargeId !== "string" ||
      !UUID_REGEX.test(chargeId) ||
      ![
        "PIX",
        "CASH",
        "TRANSFER",
        "CARD",
        "OTHER",
      ].includes(paymentMethod)
    ) {
      return res.status(400).json({
        error: "Cobrança ou método de pagamento inválido",
      });
    }

    try {
      const result = await pool.query<Charge>(
        `
        UPDATE admin_manual_charges
        SET
          status = 'PAID',
          paid_at = NOW(),
          payment_method = $2,
          confirmed_by_user_id = $3,
          updated_at = NOW()
        WHERE id = $1
          AND provider = 'LOCAL'
          AND status IN ('PENDING', 'OVERDUE')
        RETURNING *
        `,
        [chargeId, paymentMethod, adminId],
      );

      if (result.rows[0]) {
        return res.status(200).json({
          charge: result.rows[0],
          already_paid: false,
        });
      }

      const existing = await pool.query<Charge>(
        `
        SELECT *
        FROM admin_manual_charges
        WHERE id = $1
        `,
        [chargeId],
      );

      const charge = existing.rows[0];

      if (!charge) {
        return res.status(404).json({
          error: "Cobrança não encontrada",
        });
      }

      if (charge.provider === "ASAAS") {
        return res.status(409).json({
          error:
            "Cobranças do Asaas devem ser confirmadas pelo gateway",
        });
      }

      if (charge.status === "PAID") {
        return res.status(200).json({
          charge,
          already_paid: true,
        });
      }

      return res.status(409).json({
        error:
          `Não é possível pagar cobrança ${charge.status}`,
      });
    } catch (error) {
      console.error(
        "[MANUAL CHARGES] Baixa manual:",
        error,
      );

      return res.status(500).json({
        error: "Erro ao registrar pagamento manual",
      });
    }
  },
);

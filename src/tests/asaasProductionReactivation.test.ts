import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
  evaluate: vi.fn(),
  transition: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: {
    query: mocks.query,
    connect: mocks.connect,
  },
}));

vi.mock("../services/asaas/asaasSubscriptionAccessService.js", () => ({
  reconcileAsaasSubscriptionAccess: mocks.evaluate,
}));

vi.mock("../services/asaas/asaasBillingPauseTransitionService.js", () => ({
  executeAsaasBillingPauseTransition: mocks.transition,
}));

import { reviewAsaasAccessAfterPayment } from
  "../services/asaas/asaasPaymentAccessReviewService.js";

import { enforceAsaasSubscriptionAccess } from
  "../services/asaas/asaasSubscriptionAccessEnforcementService.js";

describe("Reativacao financeira Asaas Production", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.stubEnv("ASAAS_ENV", "production");
    vi.stubEnv("ASAAS_PRODUCTION_PAYMENT_REACTIVATION_ENABLED", "true");
    vi.stubEnv("ASAAS_BILLING_ACCESS_ENFORCEMENT", "false");
    vi.stubEnv("ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED", "false");

    mocks.query.mockResolvedValue({
      rows: [{
        asaas_subscription_id: "sub_123",
        billing_pause_state: "RUNNING",
      }],
      rowCount: 1,
    });

    mocks.evaluate.mockResolvedValue({
      decision: "ACTIVE",
      applied: false,
      reason: "Mensalidades pagas",
      paymentId: "pay_123",
      dueDate: "2026-12-01",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("nao executa sem a flag de Production", async () => {
    vi.stubEnv(
      "ASAAS_PRODUCTION_PAYMENT_REACTIVATION_ENABLED",
      "false",
    );

    await reviewAsaasAccessAfterPayment("pagamento_1");

    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("nao desbloqueia quando existem mensalidades vencidas", async () => {
    mocks.evaluate.mockResolvedValue({
      decision: "OVERDUE",
      applied: false,
      reason: "Pagamento pendente",
    });

    const result = await enforceAsaasSubscriptionAccess("sub_123");

    expect(result.applied).toBe(false);
    expect(result.restaurantChanged).toBe(false);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("reativa pagamento confirmado e preserva bloqueio MASTER", async () => {
    let subscriptionStatus = "OVERDUE";
    let changes = 0;

    const restaurants = [
      {
        id: "rest_financeiro",
        status: "BLOCKED",
        admin_blocked_at: null as Date | null,
        billing_blocked_at: new Date(),
      },
      {
        id: "rest_master",
        status: "BLOCKED",
        admin_blocked_at: new Date(),
        billing_blocked_at: new Date(),
      },
      {
        id: "rest_inativo",
        status: "INACTIVE",
        admin_blocked_at: new Date(),
        billing_blocked_at: new Date(),
      },
    ];
    const inactiveBefore = { ...restaurants[2]! };

    const clientQuery = vi.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ acquired: true }], rowCount: 1 };
      }

      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ released: true }], rowCount: 1 };
      }

      if(sql.includes("asaas_payment_method_changes")&&sql.includes("AS allowed"))return {rows:[{allowed:true}],rowCount:1};
      if (sql.includes("SELECT u.id AS owner_user_id")) {
        return { rows: [{ owner_user_id: "owner_1" }], rowCount: 1 };
      }

      if (sql.includes("s.id AS subscription_id")) {
        return {
          rows: [{
            subscription_id: "assinatura_1",
            owner_user_id: "owner_1",
            subscription_status: subscriptionStatus,
          }],
          rowCount: 1,
        };
      }

      if (sql.includes("FROM restaurants")) {
        return {
          rows: restaurants.map((r) => ({ ...r })),
          rowCount: restaurants.length,
        };
      }

      if (sql.includes("UPDATE subscriptions")) {
        if (subscriptionStatus === "OVERDUE") {
          subscriptionStatus = "ACTIVE";
          changes++;
          return { rows: [], rowCount: 1 };
        }

        return { rows: [], rowCount: 0 };
      }

      if (sql.includes("UPDATE restaurants")) {
        let updated = 0;

        for (const restaurant of restaurants) {
          if (
            restaurant.status === "BLOCKED" &&
            restaurant.billing_blocked_at !== null
          ) {
            restaurant.billing_blocked_at = null;
            restaurant.status =
              restaurant.admin_blocked_at !== null
                ? "BLOCKED"
                : "ACTIVE";

            updated++;
            changes++;
          }
        }

        return { rows: [], rowCount: updated };
      }

      if (
        sql.includes("BEGIN") ||
        sql.includes("COMMIT") ||
        sql.includes("ROLLBACK") ||
        sql.includes("SET LOCAL")
      ) {
        return { rows: [], rowCount: 0 };
      }

      throw new Error(`SQL inesperado no teste: ${sql.slice(0, 100)}`);
    });

    const release = vi.fn();

    mocks.connect.mockResolvedValue({
      query: clientQuery,
      release,
    });

    await reviewAsaasAccessAfterPayment("pagamento_1");

    expect(subscriptionStatus).toBe("ACTIVE");

    expect(restaurants[0]!.status).toBe("ACTIVE");
    expect(restaurants[0]!.billing_blocked_at).toBeNull();

    expect(restaurants[1]!.status).toBe("BLOCKED");
    expect(restaurants[1]!.admin_blocked_at).not.toBeNull();
    expect(restaurants[1]!.billing_blocked_at).toBeNull();

    expect(changes).toBe(3);
    expect(restaurants[2]).toEqual(inactiveBefore);

    // O mesmo pagamento não deve provocar novas alterações.
    await reviewAsaasAccessAfterPayment("pagamento_1");

    expect(changes).toBe(3);
    expect(release).toHaveBeenCalledTimes(2);
    expect(mocks.transition).not.toHaveBeenCalled();
  });

  it("aplica atraso sem tocar restaurantes INACTIVE", async () => {
    vi.stubEnv("ASAAS_PRODUCTION_OVERDUE_ENFORCEMENT_ENABLED", "true");
    mocks.evaluate.mockResolvedValue({ decision: "OVERDUE", applied: false, reason: "atraso", paymentId: "pay_123", dueDate: "2026-12-01" });
    const inactive = { id: "inactive", status: "INACTIVE", admin_blocked_at: null, billing_blocked_at: new Date() };
    const before = { ...inactive };
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }], rowCount: 1 };
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ released: true }], rowCount: 1 };
      if(sql.includes("asaas_payment_method_changes")&&sql.includes("AS allowed"))return {rows:[{allowed:true}],rowCount:1};
      if (sql.includes("SELECT u.id AS owner_user_id")) return { rows: [{ owner_user_id: "owner_1" }], rowCount: 1 };
      if (sql.includes("s.id AS subscription_id")) return { rows: [{ subscription_id: "assinatura_1", owner_user_id: "owner_1", subscription_status: "ACTIVE" }], rowCount: 1 };
      if (sql.includes("FROM restaurants")) return { rows: [inactive, { id: "operacional", status: "ACTIVE", admin_blocked_at: null, billing_blocked_at: null }], rowCount: 2 };
      if (sql.includes("UPDATE restaurants")) {
        expect(sql).toContain("status IN ('ACTIVE', 'BLOCKED')");
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE subscriptions")) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    mocks.connect.mockResolvedValue({ query, release: vi.fn() });
    expect(await enforceAsaasSubscriptionAccess("sub_123")).toMatchObject({ decision: "OVERDUE", applied: true, subscriptionChanged: true, restaurantChanged: true });
    expect(inactive).toEqual(before);
  });

  it("nao libera o enforcement geral em Production", async () => {
    vi.stubEnv("ASAAS_BILLING_ACCESS_ENFORCEMENT", "true");

    await expect(
      enforceAsaasSubscriptionAccess("sub_123"),
    ).rejects.toThrow("Production ainda nao autorizada");

    expect(mocks.connect).not.toHaveBeenCalled();
  });
});
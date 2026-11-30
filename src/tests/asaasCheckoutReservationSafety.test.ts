import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  release: vi.fn(),
  query: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { connect: mocks.connect },
}));

import {
  reserveAsaasCheckoutSession,
} from "../repositories/asaasCheckoutRepository.js";

const inputs = {
  ownerUserId: "61de2549-414b-48e3-9081-b8816ae2c3af",
  restaurantId: "114d7dd8-f5da-4d1f-b998-5b425c1dd441",
  planId: "0ac6b418-0978-425d-9672-c427b210f0c3",
  amount: 49.9,
};

const expiredPending = {
  id: "a57ab5b8-2d10-4e70-9e6d-78387942f8ed",
  owner_user_id: inputs.ownerUserId,
  restaurant_id: inputs.restaurantId,
  plan_id: inputs.planId,
  status: "PENDING",
  amount: inputs.amount,
  asaas_checkout_id: "chk_id_existente",
  expires_at: new Date("2020-01-01T00:00:00.000Z"),
};

describe("Reserva de checkout sem duplicidade", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM users")) return { rows: [{ id: inputs.ownerUserId }], rowCount: 1 };
      if (sql.includes("FROM restaurants")) return { rows: [{ id: inputs.restaurantId }], rowCount: 1 };
      if (sql.includes("FROM subscriptions")) return { rows: [], rowCount: 0 };
      if (sql.includes("FROM asaas_checkout_sessions") && sql.includes("status = 'PAID'") && sql.includes("subscription_id IS NULL")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM asaas_checkout_sessions") && sql.includes("FOR UPDATE")) {
        return { rows: [expiredPending], rowCount: 1 };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`SQL inesperado: ${sql}`);
    });
    mocks.connect.mockResolvedValue({ query: mocks.query, release: mocks.release });
  });

  it("impede outro checkout quando existe PAID sem assinatura local", async () => {
    const original = mocks.query.getMockImplementation();
    mocks.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql.includes("FROM asaas_checkout_sessions") &&
          sql.includes("status = 'PAID'") &&
          sql.includes("subscription_id IS NULL")) {
        return { rows: [{ id: "checkout_pago" }], rowCount: 1 };
      }
      return original?.(sql, values);
    });

    await expect(reserveAsaasCheckoutSession(inputs)).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.query.mock.calls.some(([sql]) =>
      String(sql).includes("INSERT INTO asaas_checkout_sessions"),
    )).toBe(false);
  });

  it("nao libera novo POST apenas porque PENDING expirou localmente", async () => {
    await expect(reserveAsaasCheckoutSession(inputs)).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.query.mock.calls.some(([sql]) =>
      String(sql).includes("INSERT INTO asaas_checkout_sessions"),
    )).toBe(false);
    expect(mocks.query.mock.calls.some(([sql]) =>
      String(sql).includes("status = 'EXPIRED'"),
    )).toBe(false);
    expect(mocks.query).toHaveBeenCalledWith("ROLLBACK");
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("bloqueia CREATING mesmo quando ultrapassa o prazo local", async () => {
    const original = mocks.query.getMockImplementation();
    mocks.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql.includes("FROM asaas_checkout_sessions") && sql.includes("FOR UPDATE")) {
        return { rows: [{ ...expiredPending, status: "CREATING", asaas_checkout_id: null }], rowCount: 1 };
      }
      return original?.(sql, values);
    });
    await expect(reserveAsaasCheckoutSession(inputs)).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.query.mock.calls.some(([sql]) =>
      String(sql).includes("INSERT INTO asaas_checkout_sessions"),
    )).toBe(false);
  });

  it("reutiliza PENDING quando o checkout ainda e valido e coincide", async () => {
    const original = mocks.query.getMockImplementation();
    mocks.query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql.includes("FROM asaas_checkout_sessions") && sql.includes("FOR UPDATE")) {
        return { rows: [{ ...expiredPending, expires_at: new Date("2099-01-01T00:00:00.000Z") }], rowCount: 1 };
      }
      return original?.(sql, values);
    });
    const result = await reserveAsaasCheckoutSession(inputs);
    expect(result.reused).toBe(true);
    expect(result.session.asaas_checkout_id).toBe("chk_id_existente");
    expect(mocks.query).toHaveBeenCalledWith("COMMIT");
  });
});

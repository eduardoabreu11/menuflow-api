import { describe, it, expect } from "vitest";
import { getFirstAsaasBillingDate } from "../services/asaas/asaasFirstBillingDate.js";

describe("Asaas Checkout — data da primeira cobranca", () => {
  it("marca a primeira cobranca para a contratacao, nao para o mes seguinte", () => {
    expect(getFirstAsaasBillingDate(new Date("2026-12-12T15:00:00.000Z"))).toBe("2026-12-12 12:02:00");
  });
  it("respeita a virada do dia em America/Sao_Paulo", () => {
    expect(getFirstAsaasBillingDate(new Date("2026-12-13T02:59:30.000Z"))).toBe("2026-12-13 00:01:30");
  });
  it("nao utiliza o fuso horario da maquina", () => {
    expect(getFirstAsaasBillingDate(new Date("2026-12-12T01:00:00.000Z"))).toBe("2026-12-11 22:02:00");
  });
  it("recusa data invalida", () => {
    expect(() => getFirstAsaasBillingDate(new Date("invalida"))).toThrow();
  });
});

import { describe, expect, it } from "vitest";
import {
  evaluateAsaasPaymentHistory,
  type AsaasPayment,
  type AsaasSubscription,
} from "../services/asaas/asaasSubscriptionAccessService.js";

const subscription: AsaasSubscription = {
  id: "sub_teste_calendario",
  customer: "cus_teste_calendario",
  status: "ACTIVE",
  cycle: "MONTHLY",
  value: 5,
  nextDueDate: "2027-02-12",
};

const paidDecember: AsaasPayment = {
  id: "pay_dezembro",
  subscription: subscription.id,
  customer: subscription.customer,
  value: 5,
  status: "CONFIRMED",
  dueDate: "2026-12-12",
};

const january: AsaasPayment = {
  id: "pay_janeiro",
  subscription: subscription.id,
  customer: subscription.customer,
  value: 5,
  status: "PENDING",
  dueDate: "2027-01-12",
};

const history = [paidDecember, january];
const evaluate = (today: string, payments: AsaasPayment[] = history) =>
  evaluateAsaasPaymentHistory(subscription, payments, today, 3);

describe("Asaas: fronteira de 3 dias de tolerancia (regra pura, sem banco/API)", () => {
  it.each([
    ["2027-01-12", "UNCHANGED"],
    ["2027-01-13", "UNCHANGED"],
    ["2027-01-14", "UNCHANGED"],
    ["2027-01-15", "UNCHANGED"],
    ["2027-01-16", "OVERDUE"],
    ["2027-01-17", "OVERDUE"],
  ] as const)("em %s retorna %s", (today, decision) => {
    const result = evaluate(today);
    expect(result.decision).toBe(decision);
    expect(result.applied).toBe(false);
    if (decision === "OVERDUE") {
      expect(result.paymentId).toBe(january.id);
      expect(result.dueDate).toBe("2027-01-12");
    }
  });

  it("cobranca futura pendente nao caracteriza inadimplencia", () => {
    const result = evaluate("2027-01-01");
    expect(result.decision).toBe("ACTIVE");
    expect(result.applied).toBe(false);
  });

  it("pagamento confirmado depois do atraso restaura a decisao ACTIVE", () => {
    const result = evaluate("2027-01-16", [
      paidDecember,
      { ...january, status: "CONFIRMED" },
    ]);
    expect(result.decision).toBe("ACTIVE");
    expect(result.applied).toBe(false);
  });

  it("status desconhecido exige revisao e nao libera acesso automaticamente", () => {
    expect(evaluate("2027-01-16", [
      paidDecember,
      { ...january, status: "REFUNDED" },
    ]).decision).toBe("REVIEW");
  });

  it("cobranca excluida ainda PENDING nao e inadimplencia", () => {
    expect(evaluate("2027-01-16", [paidDecember, {...january, deleted:true}]).decision).toBe("ACTIVE");
  });
  it("cobranca valida substituta no mesmo dia continua sujeita a tolerancia", () => {
    const items=[paidDecember,{...january,deleted:true},{...january,id:"pay_replacement"}];
    expect(evaluate("2027-01-15", items).decision).toBe("UNCHANGED");
    expect(evaluate("2027-01-16", items).decision).toBe("OVERDUE");
  });
  it("exclusao contraditoria com pagamento exige revisao", () => {
    expect(evaluate("2027-01-16", [paidDecember,{...january,deleted:true,status:"RECEIVED"}]).decision).toBe("REVIEW");
    expect(evaluate("2027-01-16", [paidDecember,{...january,deleted:true,paymentDate:"2027-01-12"}]).decision).toBe("REVIEW");
  });
  it("duplicidade de vencimento exige revisao", () => {
    expect(evaluate("2027-01-16", [
      ...history,
      { ...january, id: "pay_janeiro_duplicado" },
    ]).decision).toBe("REVIEW");
  });
});

import {
  addCalendarMonth,
  decideBillingPause,
  type BillingPauseAction,
  type BillingPauseInput,
} from "../services/asaas/asaasSubscriptionPausePolicy.js";

function verify(name: string, input: BillingPauseInput, action: BillingPauseAction,
  nextDueDate?: string, futureCount?: number): void {
  const output = decideBillingPause(input);
  if (output.action !== action ||
      (nextDueDate !== undefined && output.nextDueDate !== nextDueDate) ||
      (futureCount !== undefined && output.futurePendingPaymentIds?.length !== futureCount)) {
    throw new Error(`${name}: esperado ${action} e ${nextDueDate ?? "-"}, recebido ${JSON.stringify(output)}`);
  }
  console.log(`[OK] ${name} -> ${output.action}`);
}

const invoice = (status: string) => [{ id: "pay_nov", dueDate: "2026-11-10", status }];
const base: BillingPauseInput = {
  gatewayStatus: "ACTIVE", localState: "RUNNING", payments: invoice("OVERDUE"),
  today: "2026-11-14", graceDays: 3,
};

verify("Tolerancia no dia 13", { ...base, today: "2026-11-13" }, "NONE");
verify("Suspende no dia 14", base, "PAUSE");
verify("Vencida + futura prepara pausa e conciliacao auditada", {
  ...base, payments: [...invoice("OVERDUE"), { id: "pay_dez", dueDate: "2026-12-10", status: "PENDING" }],
}, "PAUSE", undefined, 1);
verify("Atrasada + duas futuras: todas registradas para conciliar", {
  ...base, payments: [...invoice("OVERDUE"),
    { id: "pay_dez", dueDate: "2026-12-10", status: "PENDING" },
    { id: "pay_jan", dueDate: "2027-01-10", status: "PENDING" },
  ],
}, "PAUSE", undefined, 2);
verify("Outra fatura ja vencida impede cancelamento automatico", {
  ...base, today: "2026-12-12", payments: [...invoice("OVERDUE"),
    { id: "pay_dez", dueDate: "2026-12-10", status: "PENDING" },
  ],
}, "REVIEW");
verify("Pausada aguardando pagamento", {
  ...base, gatewayStatus: "INACTIVE", localState: "PAUSED", pausePaymentId: "pay_nov", today: "2026-12-09",
}, "NONE");
verify("Reativacao com novo vencimento", {
  ...base, gatewayStatus: "INACTIVE", localState: "PAUSED", pausePaymentId: "pay_nov",
  payments: invoice("CONFIRMED"), today: "2026-12-09",
}, "RESUME", "2027-01-09");
verify("Dois meses suspensa", {
  ...base, gatewayStatus: "INACTIVE", localState: "PAUSED", pausePaymentId: "pay_nov",
  payments: invoice("CONFIRMED"), today: "2027-01-25",
}, "RESUME", "2027-02-25");
verify("Nao reativa com outra fatura aberta", {
  ...base, gatewayStatus: "INACTIVE", localState: "PAUSED", pausePaymentId: "pay_nov",
  payments: [...invoice("CONFIRMED"), { id: "pay_dez", dueDate: "2026-12-10", status: "OVERDUE" }],
  today: "2027-01-25",
}, "REVIEW");
const fivePayments: BillingPauseInput["payments"] = [
  { id: "pay_novembro", dueDate: "2026-11-01", status: "CONFIRMED" },
  { id: "pay_dezembro", dueDate: "2026-12-01", status: "CONFIRMED" },
  { id: "pay_janeiro", dueDate: "2027-01-01", status: "PENDING" },
  { id: "pay_fevereiro", dueDate: "2027-02-01", status: "PENDING" },
  { id: "pay_marco", dueDate: "2027-03-01", status: "PENDING" },
];
verify("3 futuras, zero atraso: nenhuma suspensao", {
  ...base, today: "2026-11-04", payments: fivePayments,
}, "NONE", undefined, 3);
verify("1 futura, zero atraso: nenhuma suspensao", {
  ...base, today: "2026-11-04", payments: [fivePayments[0]!, fivePayments[2]!],
}, "NONE", undefined, 1);
verify("Sem faturas em aberto", {
  ...base, today: "2026-11-04", payments: [fivePayments[0]!, fivePayments[1]!],
}, "NONE");
verify("Futura fica aberta durante suspensao: revisar", {
  ...base, gatewayStatus: "INACTIVE", localState: "PAUSED", pausePaymentId: "pay_nov",
  payments: [ ...invoice("OVERDUE"), { id: "pay_dez", dueDate: "2026-12-10", status: "PENDING" }],
}, "REVIEW", undefined, 1);
verify("Cobranca futura DELETED nao impede reativacao", {
  ...base, gatewayStatus: "INACTIVE", localState: "PAUSED", pausePaymentId: "pay_nov",
  payments: [...invoice("CONFIRMED"), { id: "pay_dez", dueDate: "2026-12-10", status: "DELETED" }],
  today: "2026-12-09",
}, "RESUME", "2027-01-09");
verify("Cobranca de suspensao DELETED exige revisao", {
  ...base, gatewayStatus: "INACTIVE", localState: "PAUSED", pausePaymentId: "pay_nov",
  payments: invoice("DELETED"), today: "2026-12-09",
}, "REVIEW");
verify("Duas dividas antigas exigem revisao", {
  ...base, today: "2026-12-15", payments: [
    { id: "pay_nov", dueDate: "2026-11-10", status: "OVERDUE" },
    { id: "pay_dez", dueDate: "2026-12-01", status: "OVERDUE" },
  ],
}, "REVIEW");
verify("Duas cobrancas com vencimento identico exigem revisao", {
  ...base, payments: [ ...invoice("PENDING"), { id: "pay_outra", dueDate: "2026-11-10", status: "PENDING" } ],
}, "REVIEW");
verify("Estorno exige revisao", { ...base, payments: invoice("REFUNDED") }, "REVIEW");
verify("Divergencia de status local e remoto", { ...base, gatewayStatus: "INACTIVE" }, "REVIEW");
verify("Operacao pendente exige conciliacao", { ...base, localState: "PAUSE_PENDING" }, "REVIEW");
verify("Evento repetido nao inicia novo ciclo", { ...base, payments: invoice("CONFIRMED") }, "NONE");
if (addCalendarMonth("2027-01-31") !== "2027-02-28" ||
    addCalendarMonth("2028-01-31") !== "2028-02-29") {
  throw new Error("Regra de fim de mes falhou");
}
console.log("TODOS OS TESTES DA POLITICA DE SUSPENSAO PASSARAM!");

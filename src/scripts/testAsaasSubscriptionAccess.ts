import { strict as assert } from "node:assert";

import {
  evaluateAsaasPaymentHistory,
  type AsaasPayment,
  type AsaasSubscription,
  type AccessDecision,
} from "../services/asaas/asaasSubscriptionAccessService.js";

const subscription: AsaasSubscription = {
  id: "sub_teste",
  customer: "cus_teste",
  status: "ACTIVE",
  cycle: "MONTHLY",
  value: 19.9,
  nextDueDate: "2026-12-01",
};

const today = "2026-11-02";
const graceDays = 3;

function payment(
  id: string,
  dueDate: string,
  status: string,
): AsaasPayment {
  return {
    id,
    subscription: subscription.id,
    customer: subscription.customer,
    status,
    value: 19.9,
    dueDate,
  };
}

function runTest(
  name: string,
  payments: AsaasPayment[],
  expected: AccessDecision,
) {
  const result = evaluateAsaasPaymentHistory(
    subscription,
    payments,
    today,
    graceDays,
  );

  assert.equal(
    result.decision,
    expected,
    `${name}: resultado incorreto`,
  );

  assert.equal(result.applied, false);

  console.log(`[OK] ${name}`);
  console.log(`     Decisão: ${result.decision}`);
  console.log(`     Motivo: ${result.reason}`);
  console.log("");
}

// 1. Mensalidade atual paga.
runTest(
  "Pagamento confirmado",
  [
    payment("pay_novembro", "2026-11-01", "CONFIRMED"),
  ],
  "ACTIVE",
);

// 2. Pagamento pendente, ainda dentro da tolerância.
runTest(
  "Pagamento dentro da tolerância",
  [
    payment("pay_novembro", "2026-11-01", "PENDING"),
  ],
  "UNCHANGED",
);

// 3. Mensalidade antiga vencida.
runTest(
  "Mensalidade atrasada",
  [
    payment("pay_outubro", "2026-10-01", "OVERDUE"),
  ],
  "OVERDUE",
);

// 4. Mensalidade nova paga, mas a antiga continua aberta.
runTest(
  "Dívida antiga não pode ser ignorada",
  [
    payment("pay_outubro", "2026-10-01", "OVERDUE"),
    payment("pay_novembro", "2026-11-01", "CONFIRMED"),
  ],
  "OVERDUE",
);

// 5. Cobrança estornada.
runTest(
  "Pagamento estornado",
  [
    payment("pay_novembro", "2026-11-01", "REFUNDED"),
  ],
  "REVIEW",
);

// 6. Todas as mensalidades pagas.
runTest(
  "Todas as mensalidades regularizadas",
  [
    payment("pay_outubro", "2026-10-01", "RECEIVED"),
    payment("pay_novembro", "2026-11-01", "CONFIRMED"),
  ],
  "ACTIVE",
);

console.log("TODOS OS TESTES PASSARAM!");
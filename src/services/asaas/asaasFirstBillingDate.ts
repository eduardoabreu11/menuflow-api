/**
 * Primeira cobranca da assinatura: contratacao no mesmo dia.
 * O Asaas define a primeira cobranca em subscription.nextDueDate.
 * Somamos 2 minutos para nao enviar um horario passado enquanto a API cria o checkout.
 * Isso NAO confirma o pagamento nem substitui conciliacao de webhook.
 */
export function getFirstAsaasBillingDate(now: Date = new Date()): string {
  if (!Number.isFinite(now.getTime())) {
    throw new Error("Data invalida para primeira cobranca Asaas");
  }
  const billingDate = new Date(now.getTime() + 2 * 60 * 1000);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(billingDate);
  const part = (key: string) => parts.find((p) => p.type === key)?.value;
  const keys = ["year", "month", "day", "hour", "minute", "second"];
  if (keys.some((k) => !part(k))) throw new Error("Fuso horario invalido para Asaas");
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}

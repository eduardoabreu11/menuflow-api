import { AppError } from "../../utils/AppError.js";

/** Usa somente a URL fornecida pelo gateway, sem montar URLs manualmente. */
export function validateAsaasCheckoutLink(link: unknown, checkoutId: string): string {
  if (typeof link !== "string" || !link.trim()) {
    throw new AppError(
      "Link do checkout indisponível. Esta sessão precisa ser conciliada antes de uma nova tentativa.",
      409,
    );
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new AppError("Link do checkout inválido retornado pelo Asaas", 502);
  }
  const host = url.hostname.toLowerCase();
  const allowedHost = host === "asaas.com" || host === "www.asaas.com" ||
    host === "sandbox.asaas.com" || host === "www.sandbox.asaas.com";
  const exactId = url.pathname.split("/").filter(Boolean).at(-1) === checkoutId ||
    url.searchParams.get("id") === checkoutId;
  if (url.protocol !== "https:" || !allowedHost || url.username || url.password ||
      !url.pathname.includes("/checkoutSession/show") || !exactId ||
      url.hash !== "") {
    throw new AppError("Link do checkout não corresponde à sessão Asaas", 502);
  }
  return url.toString();
}

/** Strict environment-bound link for the payment-method panel; legacy initial checkout unchanged. */
export function validatePaymentMethodCheckoutLink(link: unknown, checkoutId: string, environment = process.env.ASAAS_ENV): string {
  const validated = validateAsaasCheckoutLink(link, checkoutId);
  const url = new URL(validated);
  const hosts = environment === 'sandbox' ? ['sandbox.asaas.com', 'www.sandbox.asaas.com']
    : environment === 'production' ? ['asaas.com', 'www.asaas.com'] : [];
  const path = url.pathname.match(/^\/(?:000\/)?checkoutSession\/show(?:\/([A-Za-z0-9_-]+))?\/?$/);
  const pathId = path?.[1];
  const queryIds = url.searchParams.getAll('id');
  const pathMatches = pathId === checkoutId &&
    (queryIds.length === 0 || (queryIds.length === 1 && queryIds[0] === checkoutId));
  const queryMatches = !!path && !pathId && queryIds.length === 1 && queryIds[0] === checkoutId;
  if (!hosts.includes(url.hostname) || url.port || !path || (!pathMatches && !queryMatches)) {
    throw new AppError("Link do checkout não corresponde ao ambiente e à sessão Asaas", 502);
  }
  return validated;
}

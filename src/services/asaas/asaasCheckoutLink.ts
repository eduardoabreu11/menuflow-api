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

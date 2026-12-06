import { describe, expect, it } from "vitest";
import { validateAsaasCheckoutLink } from "../services/asaas/asaasCheckoutLink.js";

const id = "2ac12caf-a9d1-4e86-81c0-7f2ff71dd245";

describe("URL oficial do checkout Asaas", () => {
  it("aceita o link Production retornado na resposta real", () => {
    const link = `https://www.asaas.com/000/checkoutSession/show/${id}`;
    expect(validateAsaasCheckoutLink(link, id)).toBe(link);
  });
  it("aceita URL de checkout com id na query e sandbox", () => {
    expect(validateAsaasCheckoutLink(`https://asaas.com/checkoutSession/show?id=${id}`, id))
      .toContain(`id=${id}`);
    expect(validateAsaasCheckoutLink(`https://sandbox.asaas.com/checkoutSession/show/${id}`, id))
      .toContain(id);
  });
  it("não aceita outro checkout, hosts falsos e credenciais", () => {
    for (const link of [
      `https://www.asaas.com/000/checkoutSession/show/outro`,
      `https://asaas.com.evil.example/checkoutSession/show/${id}`,
      `http://www.asaas.com/000/checkoutSession/show/${id}`,
      `https://user:pass@asaas.com/checkoutSession/show/${id}`,
      `https://asaas.com/checkoutSession/show/${id}#fragmento`,
    ]) {
      expect(() => validateAsaasCheckoutLink(link, id)).toThrow();
    }
  });
  it("não inventa link quando falta URL na sessão recuperada", () => {
    expect(() => validateAsaasCheckoutLink(null, id)).toThrow(/indisponível/);
  });
});

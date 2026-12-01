import { describe, expect, it } from "vitest";

import {
  getAsaasAccessBaseUrl,
} from "../services/asaas/asaasAccessEnvironment.js";

describe("Ambientes Asaas - Serviu", () => {
  it("seleciona Sandbox corretamente", () => {
    expect(
      getAsaasAccessBaseUrl({ ASAAS_ENV: "sandbox" })
    ).toBe("https://api-sandbox.asaas.com/v3");
  });

  it("seleciona Production corretamente", () => {
    expect(
      getAsaasAccessBaseUrl({ ASAAS_ENV: "production" })
    ).toBe("https://api.asaas.com/v3");
  });

  it("recusa ambiente desconhecido", () => {
    expect(() =>
      getAsaasAccessBaseUrl({ ASAAS_ENV: "invalid" })
    ).toThrow("Ambiente Asaas invalido");
  });

  it("recusa Production com URL Sandbox", () => {
    expect(() =>
      getAsaasAccessBaseUrl({
        ASAAS_ENV: "production",
        ASAAS_BASE_URL: "https://api-sandbox.asaas.com/v3",
      })
    ).toThrow("incompatível");
  });

  it("recusa Sandbox com URL Production", () => {
    expect(() =>
      getAsaasAccessBaseUrl({
        ASAAS_ENV: "sandbox",
        ASAAS_BASE_URL: "https://api.asaas.com/v3",
      })
    ).toThrow("incompatível");
  });

  it("aceita barra final na URL correta", () => {
    expect(
      getAsaasAccessBaseUrl({
        ASAAS_ENV: "production",
        ASAAS_BASE_URL: "https://api.asaas.com/v3/",
      })
    ).toBe("https://api.asaas.com/v3");
  });
});

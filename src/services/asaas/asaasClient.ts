
import {
  asaasConfig,
  ensureAsaasConfigured,
} from "../../config/asaas.js";

import { AppError } from "../../utils/AppError.js";

/* =========================================================
   ERRO DE REQUISIÇÃO REJEITADA PELO ASAAS
   ========================================================= */

export class AsaasRejectedRequestError extends AppError {
  constructor(message: string) {
    super(message, 400);
    this.name = "AsaasRejectedRequestError";
  }
}

/* =========================================================
   TIPOS
   ========================================================= */

type AsaasRequestMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE";

type AsaasRequestOptions = {
  method?: AsaasRequestMethod | undefined;
  body?: unknown;
  headers?: Record<string, string> | undefined;
};

type AsaasErrorResponse = {
  errors?: Array<{
    code?: string;
    description?: string;
  }>;
};

/* =========================================================
   NORMALIZAR CAMINHO DA API
   ========================================================= */

function normalizePath(path: string) {
  return path.startsWith("/") ? path : `/${path}`;
}

/* =========================================================
   OBTER MENSAGEM DE ERRO DO ASAAS
   ========================================================= */

function getAsaasErrorMessage(data: unknown) {
  if (
    typeof data === "object" &&
    data !== null &&
    "errors" in data &&
    Array.isArray((data as AsaasErrorResponse).errors)
  ) {
    const errors =
      (data as AsaasErrorResponse).errors ?? [];

    const descriptions = errors
      .map((error) => error.description)
      .filter(Boolean);

    if (descriptions.length > 0) {
      return descriptions.join(" | ");
    }
  }

  return "Erro ao comunicar com o Asaas";
}

/* =========================================================
   CLIENTE HTTP DO ASAAS
   ========================================================= */

export async function asaasRequest<T>(
  path: string,
  options: AsaasRequestOptions = {},
): Promise<T> {
  const config = ensureAsaasConfigured();

  const requestHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "MenuFlow API",
    access_token: config.apiKey,
    ...(options.headers ?? {}),
  };

  const requestConfig: RequestInit = {
    method: options.method ?? "GET",
    headers: requestHeaders,
    signal: AbortSignal.timeout(15000),
  };

  if (options.body !== undefined) {
    requestConfig.body = JSON.stringify(options.body);
  }

  let response: Response;

  /* =========================================================
     EXECUTAR REQUISIÇÃO
     ========================================================= */

  try {
    response = await fetch(
      `${config.baseUrl}${normalizePath(path)}`,
      requestConfig,
    );
  } catch {
    // A conexão pode ter falhado após o Asaas
    // receber a requisição. Não presumimos que
    // uma cobrança não foi criada.
    throw new AppError(
      "Não foi possível conectar ao Asaas",
      502,
    );
  }

  /* =========================================================
     INTERPRETAR RESPOSTA
     ========================================================= */

  const responseText = await response.text();

  let responseData: unknown = null;

  if (responseText) {
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = responseText;
    }
  }

  /* =========================================================
     TRATAR ERROS
     ========================================================= */

  if (!response.ok) {
    const message =
      getAsaasErrorMessage(responseData);

    // Rejeição explícita pelo Asaas.
    // O serviço de checkout pode registrar
    // essa tentativa como FAILED.
    if (
      response.status === 400 ||
      response.status === 422
    ) {
      throw new AsaasRejectedRequestError(
        message,
      );
    }

    // Erros 5xx têm resultado potencialmente
    // incerto, especialmente em requisições POST.
    throw new AppError(message, 502);
  }

  return responseData as T;
}

/* =========================================================
   INFORMAÇÕES DO AMBIENTE ASAAS
   ========================================================= */

export function getAsaasEnvironmentInfo() {
  return {
    environment: asaasConfig.environment,
    baseUrl: asaasConfig.baseUrl,
    configured: Boolean(asaasConfig.apiKey),
  };
}

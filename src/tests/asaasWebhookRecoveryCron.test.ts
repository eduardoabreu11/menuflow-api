import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
  pending: vi.fn(),
  checkoutInbox: vi.fn(),
  checkouts: vi.fn(),
  expired: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { connect: mocks.connect },
}));

vi.mock("../services/asaas/asaasCheckoutWebhookInboxRecoveryService.js", () => ({
  recoverPendingAsaasCheckoutWebhooks: mocks.checkoutInbox,
}));

vi.mock("../services/asaas/asaasWebhookRecoveryService.js", () => ({
  recoverPendingAsaasWebhooks: mocks.pending,
}));

vi.mock("../services/asaas/asaasPaidCheckoutRecoveryService.js", () => ({
  recoverPaidAsaasCheckouts: mocks.checkouts,
}));

vi.mock("../services/asaas/asaasExpiredCheckoutRecoveryService.js", () => ({
  recoverExpiredAsaasCheckouts: mocks.expired,
}));
type RecoverySummary = {
  examined: number;
  processed?: number;
  recovered?: number;
  deferred: number;
  errors: number;
};

const emptySummary: RecoverySummary = {
  examined: 0,
  processed: 0,
  recovered: 0,
  deferred: 0,
  errors: 0,
};

let scheduled: (() => void) | null = null;

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    await Promise.resolve();
  }
}

async function start() {
  const { startAsaasWebhookRecovery } = await import(
    "../cron/asaasWebhookRecovery.js"
  );
  startAsaasWebhookRecovery();
  await flushAsync();
  return startAsaasWebhookRecovery;
}

function fireScheduledCycle(): void {
  if (!scheduled) {
    throw new Error("Agendador nao foi registrado");
  }
  scheduled();
}

describe("Agendador de recuperacao do Asaas", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "true");
    scheduled = null;

    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ acquired: true }] };
      }
      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ unlocked: true }] };
      }
      throw new Error(`SQL inesperado no teste: ${sql}`);
    });
    mocks.connect.mockImplementation(async () => ({
      query: mocks.query,
      release: mocks.release,
    }));
    mocks.checkoutInbox.mockResolvedValue({ ...emptySummary });
    mocks.pending.mockResolvedValue({ ...emptySummary });
    mocks.checkouts.mockResolvedValue({ ...emptySummary });
    mocks.expired.mockResolvedValue({ ...emptySummary, expired: 0 });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    vi.spyOn(globalThis, "setInterval").mockImplementation(
      ((callback: () => void) => {
        scheduled = callback;
        return { unref: () => undefined } as NodeJS.Timeout;
      }) as typeof setInterval,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    scheduled = null;
  });

  it("nao inicia quando a flag esta desativada", async () => {
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "false");

    await start();

    expect(mocks.connect).not.toHaveBeenCalled();
    expect(scheduled).toBeNull();
  });

  it("executa no inicio e a cada cinco minutos, liberando o lock", async () => {
    await start();

    expect(globalThis.setInterval).toHaveBeenCalledWith(
      expect.any(Function),
      5 * 60 * 1000,
    );
    expect(mocks.checkoutInbox).toHaveBeenCalledTimes(1);
    expect(mocks.pending).toHaveBeenCalledTimes(1);
    expect(mocks.checkouts).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledWith(false);

    fireScheduledCycle();
    await flushAsync();

    expect(mocks.checkoutInbox).toHaveBeenCalledTimes(2);
    expect(mocks.pending).toHaveBeenCalledTimes(2);
    expect(mocks.checkouts).toHaveBeenCalledTimes(2);
    expect(mocks.query.mock.calls.filter(([sql]) =>
      String(sql).includes("pg_advisory_unlock"),
    )).toHaveLength(2);
  });

  it("nao processa se outro processo ja possui a trava", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ acquired: false }] };
      }
      throw new Error("Nao deveria tentar liberar trava nao obtida");
    });

    await start();

    expect(mocks.checkoutInbox).not.toHaveBeenCalled();
    expect(mocks.pending).not.toHaveBeenCalled();
    expect(mocks.checkouts).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith(false);
  });

  it("continua recuperando checkouts quando a recuperacao de pagamentos falha", async () => {
    mocks.pending.mockRejectedValueOnce(new Error("Falha simulada"));

    await start();

    expect(mocks.checkouts).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledWith(false);
  });

  it("nao sobrepoe ciclos enquanto o anterior esta executando", async () => {
    let resolvePending!: (value: RecoverySummary) => void;
    mocks.pending.mockReturnValueOnce(
      new Promise<RecoverySummary>((resolve) => {
        resolvePending = resolve;
      }),
    );

    await start();
    fireScheduledCycle();
    await flushAsync();

    expect(mocks.checkoutInbox).toHaveBeenCalledTimes(1);
    expect(mocks.pending).toHaveBeenCalledTimes(1);
    expect(mocks.connect).toHaveBeenCalledTimes(1);

    resolvePending({ ...emptySummary });
    await flushAsync();

    expect(mocks.checkouts).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledWith(false);
  });

  it("descarta a conexao se falhar a liberacao do lock", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ acquired: true }] };
      }
      if (sql.includes("pg_advisory_unlock")) {
        throw new Error("Falha simulada no unlock");
      }
      throw new Error("SQL inesperado");
    });

    await start();

    expect(mocks.release).toHaveBeenCalledWith(true);
  });

  it("nao cria dois agendadores na mesma instancia", async () => {
    const startAgain = await start();
    startAgain();
    await flushAsync();

    expect(globalThis.setInterval).toHaveBeenCalledTimes(1);
    expect(mocks.pending).toHaveBeenCalledTimes(1);
  });
});

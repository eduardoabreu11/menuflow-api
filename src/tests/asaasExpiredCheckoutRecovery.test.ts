import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  query: vi.fn(), connect: vi.fn(), clientQuery: vi.fn(), release: vi.fn(), list: vi.fn(),
}));
vi.mock('../database/database.js', () => ({pool: {query: mocks.query, connect: mocks.connect}}));
vi.mock('../services/asaas/asaasCheckoutPaymentDiscoveryService.js', () => ({
  listAsaasCheckoutPaymentIds: mocks.list,
}));
vi.mock('../services/asaas/asaasAccessEnvironment.js', () => ({
  getAsaasAccessBaseUrl: () => 'https://api.asaas.com/v3',
}));
import {recoverExpiredAsaasCheckouts} from '../services/asaas/asaasExpiredCheckoutRecoveryService.js';
const candidate = {id: 'ae24699e-1436-444c-bcd7-209f8fab1254', owner_user_id: '14cdff22-7158-4354-bdad-2dbd606cdb67', asaas_checkout_id:'b9cdd559-90b1-4078-ba6f-1dde6ecce02a'};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ASAAS_EXPIRED_CHECKOUT_FALLBACK_ENABLED', 'false');
  mocks.query.mockResolvedValue({rows: [candidate]});
  mocks.list.mockResolvedValue([]);
  mocks.clientQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM users')) return {rowCount: 1, rows:[{id:candidate.owner_user_id}]};
    if (sql.includes('UPDATE asaas_checkout_sessions')) return {rowCount: 1, rows:[{id:candidate.id}]};
    return {rowCount: 0, rows:[]};
  });
  mocks.connect.mockResolvedValue({query: mocks.clientQuery, release:mocks.release});
});
describe('Recuperacao segura de checkout expirado', () => {
  it('nao faz alteracao quando nao ha evidencia candidata', async () => {
    mocks.query.mockResolvedValueOnce({rows:[]});
    expect((await recoverExpiredAsaasCheckouts()).examined).toBe(0);
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('nunca libera se gateway aponta cobranca', async () => {
    mocks.list.mockResolvedValueOnce(['pay_abc']);
    expect((await recoverExpiredAsaasCheckouts()).deferred).toBe(1);
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('nao libera ao falhar consulta remota', async () => {
    mocks.list.mockRejectedValueOnce(new Error('falha API'));
    expect((await recoverExpiredAsaasCheckouts()).errors).toBe(1);
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('transaciona com lock e condicoes financeiras atomicas', async () => {
    const result = await recoverExpiredAsaasCheckouts();
    expect(result.expired).toBe(1);
    const sql = mocks.clientQuery.mock.calls.find((c: unknown[]) => String(c[0]).includes('UPDATE asaas_checkout_sessions'))?.[0] as string;
    expect(sql).toContain("c.status = 'PENDING'");
    expect(sql).toContain("e.event_name = 'CHECKOUT_PAID'");
    expect(sql).toContain("s.status <> 'CANCELED'");
    expect(mocks.clientQuery).toHaveBeenCalledWith('COMMIT');
    expect(mocks.release).toHaveBeenCalled();
  });
  it('mantem pendente quando condicoes mudaram', async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users')) return {rowCount:1};
      if (sql.includes('UPDATE asaas_checkout_sessions')) return {rowCount:0};
      return {rowCount:0};
    });
    const result = await recoverExpiredAsaasCheckouts();
    expect(result.deferred).toBe(1);
    expect(result.expired).toBe(0);
  });
});

describe('Fallback opcional de expiracao', () => {
  it('desabilitado por padrao exige evidencia no filtro e no UPDATE', async () => {
    await recoverExpiredAsaasCheckouts();
    const args = mocks.query.mock.calls[0]?.[1];
    expect(args).toEqual([false, 60]);
    const update = mocks.clientQuery.mock.calls.find((c: unknown[]) => String(c[0]).includes('UPDATE asaas_checkout_sessions'));
    expect(update?.[1]).toEqual([candidate.id, candidate.owner_user_id, candidate.asaas_checkout_id, false, 60]);
  });
  it('habilitado aplica margem adicional de 60 minutos em ambas as consultas', async () => {
    vi.stubEnv('ASAAS_EXPIRED_CHECKOUT_FALLBACK_ENABLED', 'true');
    await recoverExpiredAsaasCheckouts();
    const findSql = String(mocks.query.mock.calls[0]?.[0]);
    expect(findSql).toContain("NOW() - ($2::integer * INTERVAL '1 minute')");
    expect(mocks.query.mock.calls[0]?.[1]).toEqual([true, 60]);
    const update = mocks.clientQuery.mock.calls.find((c: unknown[]) => String(c[0]).includes('UPDATE asaas_checkout_sessions'));
    expect(String(update?.[0])).toContain("NOW() - ($5::integer * INTERVAL '1 minute')");
    expect(String(update?.[0])).toContain('c.asaas_subscription_id IS NULL');
    expect(String(update?.[0])).toContain("e.event_name LIKE 'PAYMENT_%'");
    expect(update?.[1]).toEqual([candidate.id, candidate.owner_user_id, candidate.asaas_checkout_id, true, 60]);
  });
});

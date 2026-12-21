import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real PostgreSQL; only the application's pool is replaced with a dedicated pool.
// No application .env, no Asaas requests, no writes to public tables.
const db = vi.hoisted(() => ({ pool: undefined as import("pg").Pool | undefined }));
vi.mock("../database/database.js", () => ({
  pool: {
    query: (sql: string, values?: unknown[]) => db.pool!.query(sql, values),
    connect: () => db.pool!.connect(),
  },
}));
const remote = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../services/asaas/asaasClient.js", () => ({ asaasRequest: remote.request }));
import { enforceAsaasPixMonthlyAccess, recoverAsaasPixMonthlyAccess } from "../services/asaas/asaasPixMonthlyAccessService.js";
import { applyAsaasPixMonthlyRenewal } from "../services/asaas/asaasPixMonthlyRenewalService.js";
import { requirePaidOwnerAccess } from "../middlewares/requirePaidOwnerAccess.js";
import { requirePlanCreationLimit } from "../middlewares/requirePlanCreationLimit.js";
import type { Request, Response, NextFunction } from "express";

const enabled = process.env.RUN_SERVIU_PIX_PG_INTEGRATION === "1";
const schema = `pix_access_test_${randomUUID().replace(/-/g, "")}`;
const database = "serviu_access_test";
const flags = ["ASAAS_ENV", "ASAAS_PIX_MONTHLY_CREATION_ENABLED", "ASAAS_PIX_MONTHLY_RENEWAL_ENABLED", "ASAAS_PIX_MONTHLY_ACCESS_ENABLED", "DB_HOST"] as const;
const savedEnv = flags.map((key) => [key, process.env[key]] as const);
let admin: Pool | undefined;
let schemaCreated = false;

function connectionOptions() {
  if (!process.env.PGPASSWORD) throw new Error("PGPASSWORD required in test process");
  return {
    host: "localhost", port: 5432, user: "postgres", database,
    password: process.env.PGPASSWORD, ssl: false,
    connectionTimeoutMillis: 5000, statement_timeout: 10000,
  };
}

async function assertLocal(pool: Pool, expectedSchema?: string) {
  const { rows } = await pool.query<{ db: string; addr: string; schema_name: string }>(
    "SELECT current_database() AS db, host(inet_server_addr()) AS addr, current_schema() AS schema_name",
  );
  const r = rows[0];
  if (!r || r.db !== database || !["127.0.0.1", "::1"].includes(r.addr) ||
      (expectedSchema !== undefined && r.schema_name !== expectedSchema)) {
    throw new Error("Unsafe PostgreSQL connection: isolated local database/schema required");
  }
}

function pool() {
  if (!db.pool) throw new Error("Test pool not initialized");
  return db.pool;
}

// Explicit opt-in: regular test suite skips all PostgreSQL writes.
describe.skipIf(!enabled)("PIX access - real PostgreSQL, isolated schema", () => {
  beforeAll(async () => {
    admin = new Pool(connectionOptions());
    await assertLocal(admin);
    // Random generated identifier, no user input; never reuse an existing schema.
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    db.pool = new Pool({ ...connectionOptions(), max: 6, options: `-c search_path=${schema} -c timezone=America/Fortaleza` });
    await assertLocal(db.pool, schema);
    // Minimal fixture schema reproduces the columns touched by the service.
    // No copying of production data. Not a migration or a full schema replica.
    await pool().query(`
      CREATE TABLE users(id uuid PRIMARY KEY, role varchar NOT NULL, asaas_customer_id varchar);
      CREATE TABLE asaas_checkout_sessions(owner_user_id uuid, subscription_id uuid, status varchar, asaas_subscription_id varchar, id uuid DEFAULT gen_random_uuid(), asaas_checkout_id varchar, asaas_customer_id varchar);
      CREATE TABLE plans(name varchar, max_restaurants integer, max_products integer, max_categories integer);
      INSERT INTO plans VALUES ('TEST', 5, 5, 5);
      CREATE TABLE subscriptions(
        id uuid PRIMARY KEY, owner_user_id uuid NOT NULL REFERENCES users(id),
        status varchar NOT NULL, next_billing_date date NOT NULL,
        asaas_subscription_id varchar, plan_name varchar DEFAULT 'TEST', created_at timestamptz DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX subscriptions_one_owner ON subscriptions(owner_user_id) WHERE status <> 'CANCELED';
      CREATE TABLE payments(
        id uuid PRIMARY KEY, owner_user_id uuid NOT NULL REFERENCES users(id),
        subscription_id uuid NOT NULL REFERENCES subscriptions(id), amount numeric NOT NULL,
        due_date date NOT NULL, status varchar NOT NULL, paid_at timestamptz,
        gateway_provider varchar NOT NULL, gateway_payment_id varchar, gateway_status varchar, gateway_response jsonb,
        updated_at timestamptz NOT NULL DEFAULT NOW(),
        CONSTRAINT pix_test_fail_marker CHECK (
          gateway_payment_id NOT LIKE 'pay_pix_rollback_%' OR NOT (gateway_response ? 'pixRenewalAppliedAt')
        )
      );
      CREATE UNIQUE INDEX payments_one_gateway ON payments(gateway_payment_id) WHERE gateway_payment_id IS NOT NULL;
      CREATE UNIQUE INDEX payments_one_month ON payments(subscription_id, EXTRACT(YEAR FROM due_date), EXTRACT(MONTH FROM due_date)) WHERE status <> 'CANCELED';
      CREATE TABLE restaurants(id uuid PRIMARY KEY, owner_user_id uuid NOT NULL REFERENCES users(id),
        status varchar NOT NULL, billing_blocked_at timestamptz, admin_blocked_at timestamptz, updated_at timestamptz DEFAULT NOW(), CHECK (id::text NOT LIKE '00000000-%' OR billing_blocked_at IS NULL));
    `);
    process.env.ASAAS_ENV = "sandbox";
    process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = "true";
    process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED = "true";
    process.env.ASAAS_PIX_MONTHLY_ACCESS_ENABLED = "true";
    process.env.DB_HOST = "localhost";
    console.log(`[PIX PG TEST] local database=${database}; isolated schema=${schema}`);
  }, 20000);

  afterAll(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    try { if (db.pool) await db.pool.end(); }
    finally {
      try {
        if (schemaCreated && admin) {
          await assertLocal(admin);
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          console.log(`[PIX PG TEST] isolated schema removed: ${schema}`);
        }
      } finally { if (admin) await admin.end(); }
    }
  }, 20000);

  beforeEach(async()=>{ remote.request.mockReset(); await pool().query('TRUNCATE restaurants, payments, subscriptions, users, asaas_checkout_sessions'); });
  async function seed(opt: { days?: number; blocked?: boolean; card?: boolean; unproven?: boolean; fail?: boolean } = {}) {
    const owner=randomUUID(), sub=randomUUID(), payment=randomUUID(), r=randomUUID(), master=randomUUID(), other=randomUUID(), otherOwner=randomUUID();
    const customer=`cus_${owner.replace(/-/g, "")}`, gateway=`pay_${payment.replace(/-/g, "")}`;
    await pool().query("INSERT INTO users VALUES ($1,'RESTAURANT_OWNER',$2),($3,'RESTAURANT_OWNER',NULL)",[owner,customer,otherOwner]);
    const {rows}=await pool().query<{due:string;next:string}>(`WITH d AS (SELECT ((NOW() AT TIME ZONE 'America/Fortaleza')::date - $3::integer - INTERVAL '1 month')::date AS due)
      INSERT INTO subscriptions(id,owner_user_id,status,next_billing_date,asaas_subscription_id)
      SELECT $1,$2,'ACTIVE',(due+INTERVAL '1 month')::date,$4 FROM d RETURNING
      (SELECT due::text FROM d) AS due,next_billing_date::text AS next`,[sub,owner,opt.days??0,opt.card?'sub_card':null]);
    const due=rows[0]!.due;
    // For boundary tests, use a day in the current/previous month where arithmetic is exact.
    await pool().query(`INSERT INTO payments(id,owner_user_id,subscription_id,amount,due_date,status,paid_at,gateway_provider,gateway_payment_id,gateway_response)
      VALUES ($1,$2,$3,5,$4,'PAID',NOW(),'ASAAS',$5,$6::jsonb)`,[payment,owner,sub,due,gateway,JSON.stringify(opt.unproven?{}:{origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED',pixRenewalAppliedAt:new Date().toISOString()})]);
    const status=opt.blocked?'BLOCKED':'ACTIVE';
    await pool().query(`INSERT INTO restaurants(id,owner_user_id,status,billing_blocked_at,admin_blocked_at) VALUES
      ($1,$2,$3::varchar,CASE WHEN $3::varchar='BLOCKED' THEN NOW() END,NULL),($4,$2,'BLOCKED',CASE WHEN $3::varchar='BLOCKED' THEN NOW() END,NOW()),($5,$6,'ACTIVE',NULL,NULL)`,[r,owner,status,master,other,otherOwner]);
    if(opt.fail) await pool().query("INSERT INTO restaurants(id,owner_user_id,status) VALUES ('00000000-0000-4000-8000-000000000001',$1,'ACTIVE')",[owner]);
    if(opt.card) await pool().query("INSERT INTO asaas_checkout_sessions(owner_user_id,subscription_id,status,asaas_subscription_id) VALUES ($1,$2,'PAID','sub_card')",[owner,sub]);
    const reply={id:gateway,customer,externalReference:payment,billingType:'PIX',value:5,dueDate:due,status:'RECEIVED'};
    return {owner,sub,payment,r,master,other,reply};
  }
  async function snapshot(f: Awaited<ReturnType<typeof seed>>) {
    const {rows}=await pool().query(`SELECT s.status,s.next_billing_date::text AS due,r.status AS restaurant,r.billing_blocked_at::text AS bill,
      m.status AS master,m.admin_blocked_at::text AS admin,m.billing_blocked_at::text AS master_bill,o.status AS other
      FROM subscriptions s JOIN restaurants r ON r.id=$2 JOIN restaurants m ON m.id=$3 JOIN restaurants o ON o.id=$4 WHERE s.id=$1`,[f.sub,f.r,f.master,f.other]);
    return rows[0]!;
  }
  async function guard(owner:string, role='RESTAURANT_OWNER') {
    const next=vi.fn(); await requirePaidOwnerAccess({user:{id:owner,role}} as unknown as Request,{} as Response,next as NextFunction); return next;
  }
  it('mantem tolerancia ate o terceiro dia e bloqueia no quarto',async()=>{
    const a=await seed({days:3}), b=await seed({days:4});
    expect(await enforceAsaasPixMonthlyAccess(a.sub)).toMatchObject({decision:'ACTIVE',changed:false});
    expect(await enforceAsaasPixMonthlyAccess(b.sub)).toMatchObject({decision:'OVERDUE',changed:true});
    expect(await snapshot(b)).toMatchObject({status:'OVERDUE',restaurant:'BLOCKED',bill:expect.any(String),master:'BLOCKED',other:'ACTIVE'});
    expect(await enforceAsaasPixMonthlyAccess(b.sub)).toMatchObject({changed:false});
  });
  it('reativa apenas bloqueio financeiro e preserva MASTER e outro owner',async()=>{
    const f=await seed({blocked:true}); const before=await snapshot(f);remote.request.mockResolvedValue(f.reply);
    expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({decision:'ACTIVE',changed:true});
    expect(await snapshot(f)).toMatchObject({status:'ACTIVE',due:before.due,restaurant:'ACTIVE',bill:null,master:'BLOCKED',admin:before.admin,master_bill:null,other:'ACTIVE'});
    expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({changed:false});
  });
  it('nao reativa se remoto estornado ou divergente',async()=>{
    const f=await seed({blocked:true}); const before=await snapshot(f);
    for(const patch of [{status:'REFUNDED'},{value:6},{customer:'cus_wrong'}]){remote.request.mockResolvedValue({...f.reply,...patch});expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({decision:'REVIEW',changed:false});}
    expect(await snapshot(f)).toEqual(before);
  });
  it('nao aplica em cartao ou assinatura sem prova positiva',async()=>{
    for(const f of [await seed({card:true,days:4}),await seed({unproven:true,days:4})]){const before=await snapshot(f);expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({decision:'REVIEW'});expect(await snapshot(f)).toEqual(before);}
  });
  it('rollback real se falhar bloqueio de restaurante',async()=>{
    const f=await seed({days:4,fail:true}); const before=await snapshot(f);
    await expect(enforceAsaasPixMonthlyAccess(f.sub)).rejects.toMatchObject({code:'23514'});expect(await snapshot(f)).toEqual(before);
  });
  it('guard libera PIX vigente, nega expirado e preserva cartao e MASTER',async()=>{
    const a=await seed(), b=await seed({days:4}), c=await seed({card:true}), d=await seed({unproven:true});
    expect((await guard(a.owner)).mock.calls[0]).toEqual([]);expect((await guard(c.owner)).mock.calls[0]).toEqual([]);expect((await guard(d.owner)).mock.calls[0]?.[0]).toBeInstanceOf(Error);expect((await guard(b.owner)).mock.calls[0]?.[0]).toBeInstanceOf(Error);expect((await guard(a.owner,'MASTER')).mock.calls[0]).toEqual([]);
    const next=vi.fn(); await requirePlanCreationLimit('restaurant')({user:{id:b.owner,role:'RESTAURANT_OWNER'}} as unknown as Request,{} as Response,next as NextFunction);expect(next.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });
  it('restaurante INACTIVE nao contorna bloqueio MASTER em conta cartao ativa',async()=>{
    const f=await seed({card:true});
    await pool().query("UPDATE restaurants SET status='BLOCKED',admin_blocked_at=NOW() WHERE id=$1",[f.r]);
    const inactive=randomUUID();
    await pool().query("INSERT INTO restaurants(id,owner_user_id,status) VALUES ($1,$2,'INACTIVE')",[inactive,f.owner]);
    expect((await guard(f.owner)).mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((await guard(f.owner,'MASTER')).mock.calls[0]).toEqual([]);
    await pool().query("UPDATE restaurants SET status='ACTIVE',admin_blocked_at=NULL WHERE id=$1",[f.r]);
    expect((await guard(f.owner)).mock.calls[0]).toEqual([]);
  });
  it('renovacao real seguida de recuperacao do acesso financeiro',async()=>{
    const f=await seed({blocked:true});
    await pool().query("UPDATE subscriptions SET status='OVERDUE',next_billing_date=$2 WHERE id=$1",[f.sub,f.reply.dueDate]);
    await pool().query("UPDATE payments SET gateway_response=gateway_response - 'pixRenewalAppliedAt' WHERE id=$1",[f.payment]);
    expect(await applyAsaasPixMonthlyRenewal(f.payment)).toMatchObject({decision:'APPLIED'});
    expect((await snapshot(f)).restaurant).toBe('BLOCKED');remote.request.mockResolvedValue(f.reply);
    expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({decision:'ACTIVE',changed:true});
    expect(await snapshot(f)).toMatchObject({status:'ACTIVE',restaurant:'ACTIVE',master:'BLOCKED',bill:null});
  });
  it('timeout preserva bloqueio e nova tentativa reativa',async()=>{
    const f=await seed({blocked:true});const before=await snapshot(f);
    remote.request.mockRejectedValueOnce(new Error('timeout'));
    await expect(enforceAsaasPixMonthlyAccess(f.sub)).rejects.toThrow('timeout');expect(await snapshot(f)).toEqual(before);
    remote.request.mockResolvedValue(f.reply);expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({changed:true});
  });
  it('revalida valor local sob lock apos consulta remota',async()=>{
    const f=await seed({blocked:true});const before=await snapshot(f);
    remote.request.mockImplementationOnce(async()=>{await pool().query('UPDATE payments SET amount=6 WHERE id=$1',[f.payment]);return f.reply;});
    expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({decision:'REVIEW',changed:false});expect(await snapshot(f)).toEqual(before);
  });
  it('worker recupera bloqueio e reativacao, sem tocar cartao ou conta sem prova',async()=>{
    const a=await seed({days:4}),b=await seed({blocked:true}),c=await seed({card:true,days:4}),d=await seed({unproven:true,days:4}),e=await seed();
    const cardBefore=await snapshot(c),otherBefore=await snapshot(d),currentBefore=await snapshot(e);
    remote.request.mockResolvedValue(b.reply);
    expect(await recoverAsaasPixMonthlyAccess()).toEqual({examined:2,changed:2,review:0,errors:0});
    expect(await snapshot(a)).toMatchObject({status:'OVERDUE',restaurant:'BLOCKED'});
    expect(await snapshot(b)).toMatchObject({status:'ACTIVE',restaurant:'ACTIVE',master:'BLOCKED'});
    expect(await snapshot(c)).toEqual(cardBefore);expect(await snapshot(d)).toEqual(otherBefore);expect(await snapshot(e)).toEqual(currentBefore);
  });
  it('flags de escrita desligadas preservam PIX pago local; expirado negado; Production e cartao preservados',async()=>{
    const f=await seed({days:4});const a=await seed(), c=await seed({card:true}); const before=await snapshot(f);
    try {process.env.ASAAS_PIX_MONTHLY_ACCESS_ENABLED='false';process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED='false';process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED='false';expect(await enforceAsaasPixMonthlyAccess(f.sub)).toMatchObject({decision:'DEFERRED'});expect((await guard(a.owner)).mock.calls[0]).toEqual([]);expect((await guard(f.owner)).mock.calls[0]?.[0]).toBeInstanceOf(Error);process.env.ASAAS_PIX_MONTHLY_ACCESS_ENABLED='true';process.env.ASAAS_ENV='production';expect(await recoverAsaasPixMonthlyAccess()).toMatchObject({examined:0});expect((await guard(a.owner)).mock.calls[0]?.[0]).toBeInstanceOf(Error);expect((await guard(c.owner)).mock.calls[0]).toEqual([]);expect(await snapshot(f)).toEqual(before);}
    finally {process.env.ASAAS_ENV='sandbox';process.env.ASAAS_PIX_MONTHLY_ACCESS_ENABLED='true';process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED='true';process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED='true';}
  });
});

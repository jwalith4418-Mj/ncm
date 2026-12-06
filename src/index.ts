type Row = Record<string, unknown>;
export interface PgClient {
  query(sql: string, args?: string[]): Promise<{rows: Row[]}>;
  release(error?: Error | boolean): void;
}
export interface PgPool { connect(): Promise<PgClient> }
export type Balance = {balance: bigint; reserved: bigint; available: bigint};
export type RequestState = {
  userId: string; requestId: string; reserved: bigint; markupBps: number;
  status: 'pending' | 'settled' | 'released'; billingKey: string | null; upstreamId: string | null; providerRef: string | null;
  providerCost: bigint | null; charge: bigint | null;
};
export class CreditError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'CreditError'; }
}
function fail(code: string, message: string): never { throw new CreditError(code, message); }
const MAX = 9223372036854775807n;
const UNIT = 1000000000n;
const BPS = 10000n;
function amount(n: bigint) {
  if (typeof n !== 'bigint' || n < 0n || n > MAX) fail('INVALID_AMOUNT','Expected nonnegative bigint nanodollars within PostgreSQL bigint range');
  return n;
}
function identifier(s: string) {
  if (typeof s !== 'string' || !s.trim() || s.length > 200 || s.includes('\0')) fail('INVALID_ID','IDs must be nonempty strings of at most 200 characters');
  return s;
}
function markup(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 100000) fail('INVALID_MARKUP','Markup must be between 0 and 100000 basis points');
  return value;
}
/** Parses USD as integer nanodollars; rounds upwards only below one nanodollar. */
export function usdToUnits(value: string | number): bigint {
  const input = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(input);
  if (!match || match[0].length !== input.length || match[0].length > 100) fail('INVALID_AMOUNT','Expected a finite nonnegative USD amount');
  const exponent = Number(match[3] ?? 0);
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 350) fail('INVALID_AMOUNT','USD exponent out of range');
  const fraction = match[2] ?? '';
  const digits = BigInt(match[1] + fraction);
  const shift = 9 + exponent - fraction.length;
  if (shift >= 0) return amount(digits * 10n ** BigInt(shift));
  const divisor = 10n ** BigInt(-shift);
  return amount((digits + divisor - 1n) / divisor);
}
export function formatUsd(value: bigint): string {
  const abs = value < 0n ? -value : value;
  return (value < 0n ? '-' : '') + (abs / UNIT) + '.' + (abs % UNIT).toString().padStart(9,'0');
}
export function price(cost: bigint, markupBps: number): bigint {
  return amount((amount(cost) * (BPS + BigInt(markup(markupBps))) + BPS - 1n) / BPS);
}
const txt = (v: unknown) => String(v);
const big = (v: unknown) => {
  if (typeof v === 'bigint' || typeof v === 'string') return BigInt(v);
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  return fail('BAD_DB_TYPE','Postgres bigint values must not be converted to unsafe JS numbers');
};
function state(row: Row): RequestState {
  return {userId: txt(row.user_id), requestId: txt(row.request_id), reserved: big(row.reserved),
    markupBps: Number(row.markup_bps), status: row.status as RequestState['status'],
    billingKey: row.billing_key == null ? null : txt(row.billing_key),
    upstreamId: row.upstream_id == null ? null : txt(row.upstream_id),
    providerRef: row.provider_ref == null ? null : txt(row.provider_ref),
    providerCost: row.provider_cost == null ? null : big(row.provider_cost),
    charge: row.charge == null ? null : big(row.charge)};
}
function balanceOf(row?: Row): Balance {
  const balance = row ? big(row.balance) : 0n, reserved = row ? big(row.held) : 0n;
  return {balance, reserved, available: balance - reserved};
}

export class Credits {
  readonly markupBps: number;
  constructor(private readonly pool: PgPool, options: {markupBps?: number} = {}) {
    this.markupBps = markup(options.markupBps ?? 1000);
  }
  quote(providerCost: bigint) { return price(providerCost, this.markupBps); }

  private async tx<T>(userId: string, work: (db: PgClient, wallet: Balance) => Promise<T>) {
    identifier(userId);
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await db.query('INSERT INTO ai_credit_wallets(user_id) VALUES ($1) ON CONFLICT DO NOTHING',[userId]);
      const {rows} = await db.query('SELECT balance, held FROM ai_credit_wallets WHERE user_id=$1 FOR UPDATE',[userId]);
      const result = await work(db,balanceOf(rows[0]));
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try { await db.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally { db.release(discard); }
  }

  private async read<T>(work:(db:PgClient)=>Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try { return await work(db); } finally { db.release(); }
  }

  balance(userId: string): Promise<Balance> {
    return this.read(async db => balanceOf((await db.query('SELECT balance, held FROM ai_credit_wallets WHERE user_id=$1',[identifier(userId)])).rows[0]));
  }

  /** Call only from trusted server code after verifying payment status and amount. */
  credit(userId: string, paymentRef: string, units: bigint) {
    identifier(paymentRef);
    if (amount(units) === 0n) fail('INVALID_AMOUNT','Top-up must be greater than zero');
    return this.tx(userId, async db => {
      const {rows} = await db.query('INSERT INTO ai_credit_topups(payment_ref,user_id,amount) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING payment_ref',[paymentRef,userId,txt(units)]);
      if (!rows.length) {
        const existing = (await db.query('SELECT user_id,amount FROM ai_credit_topups WHERE payment_ref=$1',[paymentRef])).rows[0];
        if (!existing || existing.user_id !== userId || big(existing.amount) !== units) fail('ID_CONFLICT','Payment ID has different recorded details');
        return {applied:false};
      }
      await db.query('UPDATE ai_credit_wallets SET balance=balance+$2::bigint WHERE user_id=$1',[userId,txt(units)]);
      return {applied:true};
    });
  }

  /** Only the caller that receives accepted:true should start the upstream call. */
  reserve(userId: string, requestId: string, maxProviderCost: bigint, billingKey?: string) {
    identifier(requestId);
    if (billingKey !== undefined) identifier(billingKey);
    const hold = this.quote(maxProviderCost);
    if (hold === 0n) fail('INVALID_AMOUNT','Reservation must be greater than zero');
    return this.tx(userId, async (db,wallet) => {
      const existing = await this.lookup(db,userId,requestId);
      if (existing) {
        if (existing.billingKey !== (billingKey ?? null)) fail('POLICY_CONFLICT','Request ID is bound to a different billing policy');
        return {accepted:false, request:existing};
      }
      if (wallet.available < hold) fail('INSUFFICIENT_CREDITS','Not enough available credits');
      const {rows} = billingKey === undefined
        ? await db.query('INSERT INTO ai_credit_requests(user_id,request_id,reserved,markup_bps) VALUES ($1,$2,$3,$4) RETURNING *',[userId,requestId,txt(hold),txt(this.markupBps)])
        : await db.query('INSERT INTO ai_credit_requests(user_id,request_id,reserved,markup_bps,billing_key) VALUES ($1,$2,$3,$4,$5) RETURNING *',[userId,requestId,txt(hold),txt(this.markupBps),billingKey]);
      await db.query('UPDATE ai_credit_wallets SET held=held+$2::bigint WHERE user_id=$1',[userId,txt(hold)]);
      return {accepted:true, request:state(rows[0])};
    });
  }

  getRequest(userId: string, requestId: string) {
    return this.read(db => this.lookup(db,identifier(userId),identifier(requestId)));
  }

  listPending(limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) fail('INVALID_LIMIT','Expected a limit between 1 and 1000');
    return this.read(async db => (await db.query("SELECT * FROM ai_credit_requests WHERE status='pending' ORDER BY created_at,user_id,request_id LIMIT $1",[txt(limit)])).rows.map(state));
  }

  private async lookup(db: PgClient,userId:string,requestId:string) {
    const {rows} = await db.query('SELECT * FROM ai_credit_requests WHERE user_id=$1 AND request_id=$2',[userId,requestId]);
    return rows[0] ? state(rows[0]) : null;
  }
  private async require(db:PgClient,userId:string,requestId:string) {
    return await this.lookup(db,userId,requestId) ?? fail('REQUEST_NOT_FOUND','Reservation does not exist');
  }
  private async bind(db:PgClient, req:RequestState, providerRef:string, upstreamId?:string) {
    if (req.providerRef && req.providerRef !== providerRef) fail('ID_CONFLICT','Request already has another generation ID');
    if (req.upstreamId && upstreamId && req.upstreamId !== upstreamId) fail('ID_CONFLICT','Request already has another upstream ID');
    if (req.providerRef && (!upstreamId || req.upstreamId)) return req;
    try {
      const {rows} = upstreamId === undefined
        ? await db.query('UPDATE ai_credit_requests SET provider_ref=$3 WHERE user_id=$1 AND request_id=$2 RETURNING *',[req.userId,req.requestId,providerRef])
        : await db.query('UPDATE ai_credit_requests SET provider_ref=$3,upstream_id=$4 WHERE user_id=$1 AND request_id=$2 RETURNING *',[req.userId,req.requestId,providerRef,upstreamId]);
      return state(rows[0]);
    } catch(e) {
      if ((e as {code?:string})?.code === '23505') fail('ID_CONFLICT','Generation ID is already assigned to another request');
      throw e;
    }
  }

  attachGeneration(userId:string,requestId:string,providerRef:string, binding?:{billingKey:string;upstreamId:string}) {
    identifier(requestId); identifier(providerRef);
    return this.tx(userId,async db => {
      const req = await this.require(db,userId,requestId);
      if (req.billingKey !== (binding?.billingKey ?? null)) fail('POLICY_CONFLICT','Incorrect billing policy');
      if (req.status === 'released') fail('ALREADY_RELEASED','Cannot attach a generation to a released request');
      return this.bind(db,req,providerRef,binding?.upstreamId);
    });
  }

  settle(userId:string,requestId:string,providerRef:string,providerCost:bigint,binding?:{billingKey:string;upstreamId:string}) {
    identifier(requestId); identifier(providerRef); amount(providerCost);
    return this.tx(userId,async db => {
      let req = await this.require(db,userId,requestId);
      if (req.billingKey !== (binding?.billingKey ?? null)) fail('POLICY_CONFLICT','Incorrect billing policy');
      if (req.status === 'released') fail('ALREADY_RELEASED','Cannot settle a released request');
      req = await this.bind(db,req,providerRef,binding?.upstreamId);
      if (req.status === 'settled') {
        if (req.providerCost !== providerCost) fail('COST_CONFLICT','A different cost was already settled for this request');
        return req;
      }
      const charge = price(providerCost,req.markupBps);
      const {rows} = await db.query("UPDATE ai_credit_requests SET status='settled',provider_cost=$3,charge=$4,finished_at=now() WHERE user_id=$1 AND request_id=$2 RETURNING *",[userId,requestId,txt(providerCost),txt(charge)]);
      await db.query('UPDATE ai_credit_wallets SET balance=balance-$2::bigint,held=held-$3::bigint WHERE user_id=$1',[userId,txt(charge),txt(req.reserved)]);
      return state(rows[0]);
    });
  }

  /** Release only when you know no provider charge can arrive. */
  releaseUncharged(userId:string,requestId:string) {
    identifier(requestId);
    return this.tx(userId,async db => {
      const req = await this.require(db,userId,requestId);
      if (req.status === 'settled' || req.providerRef) fail('POSSIBLY_BILLED','A submitted generation must be reconciled');
      if (req.status === 'released') return req;
      const {rows} = await db.query("UPDATE ai_credit_requests SET status='released',finished_at=now() WHERE user_id=$1 AND request_id=$2 RETURNING *",[userId,requestId]);
      await db.query('UPDATE ai_credit_wallets SET held=held-$2::bigint WHERE user_id=$1',[userId,txt(req.reserved)]);
      return state(rows[0]);
    });
  }
}

type JsonObject = Record<string, unknown>;
function obj(v:unknown): JsonObject {
  return v !== null && typeof v === 'object' ? v as JsonObject : {};
}
function readCost(value:unknown): bigint {
  if (typeof value !== 'string' && typeof value !== 'number') fail('COST_PENDING','Provider did not return a final cost');
  return usdToUnits(value);
}
/** Only pass trusted upstream response data. The v1 adapter excludes BYOK. */
export function openRouterCost(response:unknown): bigint {
  const usage = obj(obj(response).usage);
  if (usage.is_byok === true) fail('UNSUPPORTED_BYOK','Use a funded OpenRouter key without BYOK');
  return readCost(usage.cost);
}
export async function settleOpenRouter(credits:Credits,userId:string,requestId:string,response:unknown) {
  const payload = obj(response);
  if (typeof payload.id !== 'string') fail('MISSING_GENERATION','Missing OpenRouter generation ID');
  await credits.attachGeneration(userId,requestId,payload.id);
  return credits.settle(userId,requestId,payload.id,openRouterCost(payload));
}
/** Look up an attached generation. A failed lookup never releases funds. */
export async function reconcileOpenRouter(credits:Credits,userId:string,requestId:string,apiKey:string,fetcher:typeof fetch = fetch) {
  const request = await credits.getRequest(userId,requestId);
  if (!request) fail('REQUEST_NOT_FOUND','Reservation does not exist');
  if (request.status !== 'pending') return request;
  if (request.billingKey) fail('POLICY_CONFLICT','Use the server meter to reconcile this request');
  if (!request.providerRef) fail('MISSING_GENERATION','No provider ID recorded: review the request before retrying or releasing');
  const url = new URL('https://openrouter.ai/api/v1/generation');
  url.searchParams.set('id',request.providerRef);
  const response = await fetcher(url,{headers:{Authorization:'Bearer '+apiKey},signal:AbortSignal.timeout(10000),redirect:'error'});
  if (!response.ok) fail('LOOKUP_FAILED','OpenRouter generation lookup returned HTTP '+response.status);
  const data = obj(obj(await response.json()).data);
  if (data.id !== request.providerRef) fail('ID_CONFLICT','OpenRouter returned a different generation ID');
  if (data.is_byok === true) fail('UNSUPPORTED_BYOK','Use a funded OpenRouter key without BYOK');
  return credits.settle(userId,requestId,request.providerRef,readCost(data.total_cost));
}

/** Drop-in wrapper for an existing nonstreaming OpenRouter call. */
export async function withOpenRouterCredits<T>(
  credits: Credits,
  input: {userId:string; requestId:string; maxProviderCost:bigint},
  upstream: () => Promise<T>
): Promise<{executed:false; request:RequestState} | {executed:true; request:RequestState; response:T}> {
  const {userId,requestId,maxProviderCost} = input;
  const hold = await credits.reserve(userId,requestId,maxProviderCost);
  if (!hold.accepted) return {executed:false,request:hold.request};
  // A thrown callback may have reached the provider. Leave its hold pending.
  const response = await upstream();
  const request = await settleOpenRouter(credits,userId,requestId,response);
  return {executed:true,request,response};
}

export { ServerMeter, loadPolicy, verifyPaymentHmac } from "./meter.js";
export type { Provider, PricePolicy, PriceRoute, MeteredRequest, ChargeEvidence } from "./meter.js";

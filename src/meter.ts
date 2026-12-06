import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { CreditError, Credits, usdToUnits, type RequestState } from './index.js';

const providers = ['openrouter','vercel','cloudflare','bedrock','mistral','requesty','openai','anthropic'] as const;
export type Provider = typeof providers[number];
const reported = new Set<Provider>(['openrouter','vercel','cloudflare','requesty']);
const LIMIT = (1n << 63n) - 1n;
type Rates = readonly [string,string,string,string];
type Common = {name:string;provider:Provider;scope:string;model:string;maxInputTokens:number;maxOutputTokens:number;maxProviderUnits:string};
export type PriceRoute = Readonly<Common & ({mode:'reported'} | {mode:'tokens';rates:Rates})>;
export type PricePolicy = Readonly<{version:1;routes:readonly PriceRoute[]}>;
export type MeteredRequest = {userId:string;requestId:string;route:string};
export type ChargeEvidence = {id:string;providerCost:bigint;source:'reported'|'calculated'};
const reject = (code:string, message:string):never => {throw new CreditError(code,message);};
const obj = (value:unknown):Record<string,unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : {};
const name = (v:unknown):string => typeof v==='string' && v.length<=120 && /^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.exec(v)?.[0]===v ? v : reject('BAD_POLICY','Invalid policy identifier');
const units = (value:unknown):string => {
  if (typeof value!=='string' || value.length>19 || /^[0-9]+$/.exec(value)?.[0]!==value || BigInt(value)>LIMIT) reject('BAD_POLICY','Invalid amount in compiled policy');
  return String(value);
};
function count(value:unknown, optional=false):number {
  if (optional && (value===undefined || value===null)) return 0;
  if (typeof value!=='number' || !Number.isSafeInteger(value) || value<0 || value>1e9) return reject('INVALID_USAGE','Missing or invalid token count');
  return value;
}
const max = (values:bigint[])=>values.reduce((a,b)=>a>b?a:b,0n);
const perMillion = (numerator:bigint)=>(numerator+999999n)/1000000n;
const hash = (s:string)=>createHash('sha256').update(s).digest('hex');

/** Parse trusted compiler output. This is validation, not signature verification. */
export function loadPolicy(compiled:unknown): PricePolicy {
  if (typeof compiled==='string' && compiled.length>2_000_000) reject('BAD_POLICY','Compiled policy too large');
  let raw:unknown=compiled;
  if (typeof raw==='string') {
    try {raw=JSON.parse(raw);} catch {return reject('BAD_POLICY','Malformed JSON policy');}
  }
  const {version,routes}=obj(raw);
  if (version!==1 || !Array.isArray(routes) || routes.length<1 || routes.length>4096) return reject('BAD_POLICY','Unsupported policy version or size');
  const names=new Set<string>();
  const parsed=routes.map((entry):PriceRoute=>{
    const v=obj(entry);
    const provider=v.provider as Provider;
    if (!providers.includes(provider)) return reject('BAD_POLICY','Unsupported provider');
    const route=name(v.name);
    if (names.has(route)) return reject('BAD_POLICY','Duplicate route');
    names.add(route);
    const maxInputTokens=count(v.maxInputTokens), maxOutputTokens=count(v.maxOutputTokens);
    if (![maxInputTokens,maxOutputTokens].every(n=>n>0&&n<=10_000_000)) return reject('BAD_POLICY','Invalid route token limits');
    const common:Common={name:route,provider,scope:name(v.scope),model:name(v.model),maxInputTokens,maxOutputTokens,maxProviderUnits:units(v.maxProviderUnits)};
    if (BigInt(common.maxProviderUnits)===0n) return reject('BAD_POLICY','Route requires a positive hold');
    if (v.mode==='reported' && reported.has(provider)) return Object.freeze({...common,mode:'reported'});
    if (v.mode!=='tokens' || reported.has(provider) || !Array.isArray(v.rates) || v.rates.length!==4) return reject('BAD_POLICY','Invalid provider mode or rates');
    const rates=Object.freeze(v.rates.map(units)) as Rates;
    const [a,b,c,d]=rates.map(BigInt);
    if ((provider==='mistral'||provider==='openai') && d!==0n) return reject('BAD_POLICY','Unexpected cache-write rate');
    const bound=perMillion(BigInt(maxInputTokens)*max([a,c,d])+BigInt(maxOutputTokens)*b);
    if (bound!==BigInt(common.maxProviderUnits)) return reject('BAD_POLICY','Compiled token hold does not match the rates');
    return Object.freeze({...common,mode:'tokens',rates});
  });
  return Object.freeze({version:1,routes:Object.freeze(parsed)});
}
function identifier(value:unknown):string {
  return typeof value==='string' && value.length>0 && value.length<=256 && !/[\u0000-\u001f\u007f]/.test(value) ? value : reject('MISSING_GENERATION','Missing or invalid upstream request ID');
}
function cost(value:unknown):bigint {
  if (typeof value!=='number'&&typeof value!=='string') return reject('COST_PENDING','Final cost was not returned');
  return usdToUnits(value);
}
function nonByok(value:Record<string,unknown>) {
  if (value.is_byok===true || value.isByok===true || value.byok===true) reject('UNSUPPORTED_BYOK','This adapter expects provider-funded reported spend, not BYOK fees');
}
function reportedEvidence(route:PriceRoute,value:unknown):ChargeEvidence {
  const data=obj(value), usage=obj(data.usage);
  if ('error' in data && data.error!==null && data.error!==undefined) return reject('COST_PENDING','Upstream returned an error; reconcile before charging');
  nonByok(data); nonByok(usage);
  if (route.provider==='vercel') {
    const gateway=obj(obj(data.providerMetadata).gateway);
    nonByok(gateway);
    return {id:identifier(gateway.generationId),providerCost:cost(gateway.cost),source:'reported'};
  }
  if (route.provider==='cloudflare') {
    // The caller provides the authenticated API result (not chat JSON or a browser-supplied log).
    if (data.success!==true) return reject('COST_PENDING','Authenticated Cloudflare log is not available');
    const log=obj(data.result);
    return {id:identifier(log.id),providerCost:cost(log.cost),source:'reported'};
  }
  return {id:identifier(data.id),providerCost:cost(usage.cost),source:'reported'};
}
function tokenEvidence(route:Extract<PriceRoute,{mode:'tokens'}>,payload:unknown):ChargeEvidence {
  const data=obj(payload), usage=obj(data.usage);
  if ('error' in data && data.error!==null && data.error!==undefined) return reject('COST_PENDING','Upstream returned an error; reconcile before charging');
  let input:number, output:number, cached:number, written=0;
  let id:unknown=data.id;
  if (route.provider!=="bedrock" && data.model!==route.model) return reject("UNSUPPORTED_USAGE","Returned model does not match the pinned pricing rule");
  if(route.provider==='bedrock') {
    id=obj(data.$metadata).requestId;
    input=count(usage.inputTokens); output=count(usage.outputTokens);
    cached=count(usage.cacheReadInputTokens,true); written=count(usage.cacheWriteInputTokens,true);
    // This v1 token policy supports cache writes only when the operator pins a single 5-minute tier.
    if (Array.isArray(usage.cacheDetails) && usage.cacheDetails.some(v=>!['5m',undefined].includes(obj(v).ttl as string|undefined))) {
      return reject('UNSUPPORTED_USAGE','Bedrock cache tier needs a separate pricing profile');
    }
  } else if(route.provider==='anthropic') {
    input=count(usage.input_tokens); output=count(usage.output_tokens);
    cached=count(usage.cache_read_input_tokens,true); written=count(usage.cache_creation_input_tokens,true);
    if (count(obj(usage.cache_creation).ephemeral_1h_input_tokens,true)>0) return reject('UNSUPPORTED_USAGE','Anthropic one-hour cache writes are not priced by this policy');
  } else {
    const totalInput=count(usage.prompt_tokens);
    output=count(usage.completion_tokens);
    const extras = [obj(usage.prompt_tokens_details),obj(usage.completion_tokens_details)];
    if (extras.some(d=>count(d.audio_tokens,true)>0)) return reject('UNSUPPORTED_USAGE','Audio token usage is not supported');
    cached=count(extras[0].cached_tokens,true);
    if(cached>totalInput) return reject('INVALID_USAGE','Cached token count exceeds total prompt tokens');
    input=totalInput-cached;
  }
  const idValue=identifier(id);
  const [a,b,c,d]=route.rates.map(BigInt);
  const value=perMillion(BigInt(input)*a+BigInt(output)*b+BigInt(cached)*c+BigInt(written)*d);
  if (value>LIMIT) return reject('INVALID_USAGE','Calculated amount exceeds the ledger range');
  return {id:idValue,providerCost:value,source:'calculated'};
}

function payloadId(route:PriceRoute,payload:unknown):string {
  const data=obj(payload);
  if (route.provider==='vercel') return identifier(obj(obj(data.providerMetadata).gateway).generationId);
  if (route.provider==='cloudflare') {
    if(data.success!==true) return reject('COST_PENDING','Authenticated Cloudflare log is not available');
    return identifier(obj(data.result).id);
  }
  if (route.provider==='bedrock') return identifier(obj(data.$metadata).requestId);
  return identifier(data.id);
}

export class ServerMeter {
  readonly policy: PricePolicy;
  private readonly routes: Map<string,PriceRoute>;
  constructor(private readonly credits:Credits,compiled:unknown) {
    this.policy=loadPolicy(compiled);
    this.routes=new Map(this.policy.routes.map(route=>[route.name,route]));
  }
  route(alias:string) {return this.routes.get(alias)??reject('UNKNOWN_ROUTE','Requested model is not enabled');}
  private key(route:PriceRoute){return 'v1:'+hash(JSON.stringify(route));}
  private prefix(route:PriceRoute){return route.provider+':'+hash(route.scope).slice(0,32)+':';}
  private reference(route:PriceRoute,id:string){return this.prefix(route)+hash(identifier(id));}
  async begin(input:MeteredRequest) {
    const route=this.route(input.route);
    return this.credits.reserve(input.userId,input.requestId,BigInt(route.maxProviderUnits),this.key(route));
  }
  private async checked(input:MeteredRequest) {
    const route=this.route(input.route);
    const req=await this.credits.getRequest(input.userId,input.requestId);
    if (!req || req.billingKey!==this.key(route)) return reject('POLICY_CONFLICT','Request is not bound to this pricing policy; use the original policy snapshot');
    return {route,req};
  }
  /** Store the trusted upstream ID before its usage or billing record arrives. */
  async track(input:MeteredRequest,id:string) {
    const {route}=await this.checked(input);
    return this.credits.attachGeneration(input.userId,input.requestId,this.reference(route,id),{billingKey:this.key(route),upstreamId:id});
  }
  preview(alias:string,payload:unknown):ChargeEvidence {
    const route=this.route(alias);
    return route.mode==='reported'?reportedEvidence(route,payload):tokenEvidence(route,payload);
  }
  async complete(input:MeteredRequest,payload:unknown) {
    const {route}=await this.checked(input);
    const upstreamId=payloadId(route,payload);
    const binding={billingKey:this.key(route),upstreamId};
    try {
      const evidence=this.preview(route.name,payload);
      return await this.credits.settle(input.userId,input.requestId,this.reference(route,evidence.id),evidence.providerCost,binding);
    } catch (error) {
      // Save the ID even if usage was absent, while preserving the original failure.
      if (error instanceof CreditError && ['COST_PENDING','INVALID_USAGE','INVALID_AMOUNT','UNSUPPORTED_BYOK','UNSUPPORTED_USAGE'].includes(error.code)) {
        await this.credits.attachGeneration(input.userId,input.requestId,this.reference(route,upstreamId),binding);
      }
      throw error;
    }
  }
  /** For trusted payloads; automatic provider retries must be disabled by the caller. */
  async run<T>(input:MeteredRequest,upstream:(route:PriceRoute)=>Promise<T>):Promise<{executed:false;request:RequestState}|{executed:true;request:RequestState;response:T}> {
    const hold=await this.begin(input);
    if(!hold.accepted)return {executed:false,request:hold.request};
    const response=await upstream(this.route(input.route));
    // A failed call can still be billed, so never auto-release.
    const request=await this.complete(input,response);
    return {executed:true,request,response};
  }
  /** Look up a previously tracked OpenRouter generation using its server-stored raw ID. No client ID required. */
  async reconcileOpenRouter(input:MeteredRequest,apiKey:string,fetcher:typeof fetch=fetch) {
    const {route,req}=await this.checked(input);
    const id=req.upstreamId;
    if(route.provider!=='openrouter'||!id||req.providerRef!==this.reference(route,id)) return reject('ID_CONFLICT','Generation ID is not bound to this request');
    if(req.status!=='pending')return req;
    const url=new URL('https://openrouter.ai/api/v1/generation');
    url.searchParams.set('id',identifier(id));
    const response=await fetcher(url,{headers:{Authorization:'Bearer '+apiKey},signal:AbortSignal.timeout(10000),redirect:'error'});
    if(!response.ok)return reject('LOOKUP_FAILED','OpenRouter generation lookup failed');
    const data=obj(obj(await response.json()).data);
    nonByok(data);
    if(data.id!==id)return reject('ID_CONFLICT','Generation lookup returned a different ID');
    return this.complete(input,{id,usage:{cost:data.total_cost}});
  }
  /** Cloudflare cost comes from authenticated logs, not the OpenAI-compatible response. */
  async reconcileCloudflare(input:MeteredRequest, config:{accountId:string;gatewayId:string;apiToken:string},fetcher:typeof fetch=fetch) {
    const {route,req}=await this.checked(input);
    const {accountId,gatewayId,apiToken}=config;
    const logId=req.upstreamId;
    if(route.provider!=='cloudflare'||!logId||req.providerRef!==this.reference(route,logId))return reject('ID_CONFLICT','Cloudflare log ID is not bound to this request');
    const pathPart=(v:string) => typeof v==='string' && /^[A-Za-z0-9_-]+$/.exec(v)?.[0]===v && v.length<=150 ? v : reject('INVALID_ID','Invalid Cloudflare log or account path');
    if(req.status!=='pending')return req;
    const url=new URL('https://api.cloudflare.com/client/v4/accounts/'+pathPart(accountId)+'/ai-gateway/gateways/'+pathPart(gatewayId)+'/logs/'+pathPart(logId));
    const response=await fetcher(url,{headers:{Authorization:'Bearer '+apiToken},signal:AbortSignal.timeout(10000),redirect:'error'});
    if(!response.ok)return reject('LOOKUP_FAILED','Cloudflare log lookup failed');
    const payload:unknown=await response.json();
    if(obj(obj(payload).result).id!==logId)return reject('ID_CONFLICT','Cloudflare returned a different log ID');
    return this.complete(input,payload);
  }
}

/**
 * Optional helper for own systems that sign "timestamp.rawBody" with SHA256.
 * For payment providers use their official signature verifier instead.
 */
export function verifyPaymentHmac(rawBody:Uint8Array,timestampSeconds:number,signatureHex:string,secret:Uint8Array,nowSeconds=Math.floor(Date.now()/1000)):boolean {
  if(!Number.isSafeInteger(timestampSeconds)||!Number.isSafeInteger(nowSeconds)||Math.abs(nowSeconds-timestampSeconds)>300||secret.length<32||rawBody.length>1_048_576||typeof signatureHex!=='string'||/^[0-9a-f]{64}$/i.exec(signatureHex)?.[0]!==signatureHex)return false;
  const expected=createHmac('sha256',secret).update(String(timestampSeconds)+'.').update(rawBody).digest();
  return timingSafeEqual(expected,Buffer.from(signatureHex,'hex'));
}

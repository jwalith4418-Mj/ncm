# NCM · Nuratix Credit Manager

Server-only TypeScript/Node.js billing for an existing AI app. Postgres holds the wallet and transaction history. A dependency-free Rust compiler checks your rate rules and emits deterministic JSON at build time. npm consumers do **not** install Rust, Next.js, or a native runtime.

NCM meters usage and manages prepaid USD or token-based credits; it does not replace your AI SDK, sign-in, or checkout. It is open-source (MIT). The provider integrations are tested against fixtures, not verified with live credentials. No real money has moved.

## License and contributions

NCM is [MIT licensed](LICENSE). You don't need to contact us or ask permission to
self-host it, modify it, or use it commercially. Keep the copyright and license
notices with copies or substantial portions. See [Using NCM](LICENSING.md) for details.

Want to help? Read the [contributing guide](CONTRIBUTING.md), pick a
[good first issue](https://github.com/nuratix/ncm/labels/good%20first%20issue), or
ask a question in [Discussions](https://github.com/nuratix/ncm/discussions).

## Build and install from source

This release is on GitHub. Until it is published to the npm registry as `@nuratix/ncm`,
build a local tarball and install it into your server app:

```sh
git clone https://github.com/nuratix/ncm.git
cd ncm
git checkout v0.3.0
npm ci
npm pack
```

From your server app directory, use the path to the tarball you just built:

```sh
npm install /path/to/ncm/nuratix-ncm-0.3.0.tgz pg
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f node_modules/@nuratix/ncm/schema.sql
```

Use Node.js 22+ with ESM and a server-side Postgres connection. If upgrading from
`@nuratix/ai-credits`, update your imports and rerun the schema with a migration role.
The migration adds token wallets without replacing existing USD balances. Legacy
OpenRouter settlement functions remain available; pending metered requests still use
their original pricing policy.

## Compile your server's pricing policy

In the source ZIP, copy `policies/example.policy` and replace the **fictional** model IDs, bounds, and rates. A policy begins with `policy 1` and can contain these rules (one per line; `#` begins a comment):

```text
route NAME PROVIDER ACCOUNT_SCOPE PINNED_MODEL MAX_INPUT MAX_OUTPUT reported MAX_REQUEST_USD
route NAME PROVIDER ACCOUNT_SCOPE PINNED_MODEL MAX_INPUT MAX_OUTPUT tokens INPUT OUTPUT CACHE_READ CACHE_WRITE
```

Rate fields are USD per million tokens, with up to nine decimal places. Scope is a stable server-side name for the account or credential namespace; use the same scope when rotating the key for the same account. The pricing compiler rejects unknown providers, duplicate aliases, unsupported mode combinations, malformed decimals, unsafe range and ambiguous arguments. For token rules it computes a conservative hold by applying the most expensive enabled input rate to the full input bound. Reported-cost rules use the upper bound configured by the operator, **not** an automatically verified maximum. Rates are not auto-updated.

```sh
cargo test --locked --manifest-path compiler/Cargo.toml
cargo run --locked --quiet --manifest-path compiler/Cargo.toml -- policies/example.policy > /tmp/prices.json
```

Deploy the compiled file with your backend, outside any publicly served directory. Load it from a trusted deployment artifact, not a browser upload or untrusted remote origin. Keep the version that outstanding holds used until they are settled. A policy digest in Postgres prevents a changed rate rule from silently settling an old request. The compiler is not a signer or a source of live rates.

## Wrap an existing chat call

```js
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { Credits, ServerMeter, usdToUnits } from '@nuratix/ncm';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const credits = new Credits(pool, { markupBps: 1000 }); // 10% markup
const meter = new ServerMeter(credits, await readFile(process.env.AI_POLICY_FILE, 'utf8'));

// After checking the payment provider's signature and successful paid status,
// verify the order's owner, USD amount, and product against your server records.
// Use the canonical payment ID, not the event ID.
await credits.credit(sessionUserId, 'verified-payment:' + order.id, usdToUnits('5.00'));

const result = await meter.run(
  { userId: sessionUserId, requestId: stableRequestId, route: 'configured-alias' },
  (policy) => existingChatCall({
    model: policy.model,
    maxOutputTokens: policy.maxOutputTokens,
    // Enforce policy.maxInputTokens against all billable input including history.
    prompt: validatedPrompt,
  }),
);
// If executed is false, the request was already reserved or processed.
// Return safe fields (e.g. assistant text or a public status), not the raw result.
```

The example `examples/secure-chat.mjs` uses a real session verifier and a rate limiter supplied by your app. It allows only the prompt and an approved route alias in the request body, rejects other fields, checks the browser origin, and applies a body size limit. Keep all mutable billing endpoints, provider keys, wallet write access, pricing config, and balance calculations on the server. The npm browser entry throws instead of exporting ledger code. The wallet only trusts authenticated routes and verified payment callbacks; an editable number in a browser is never authority.

## Provider adapters

| Provider | Accepted trusted server evidence |
| --- | --- |
| [OpenRouter](https://openrouter.ai/docs/api/api-reference/generations/get-generation) | Chat completion `id` and `usage.cost`, or a generation lookup through `reconcileOpenRouter`. Funded routing only, not BYOK. |
| [Vercel AI Gateway](https://examples.vercel.com/academy/ai-gateway/ai-gateway-pricing) | AI SDK's resolved `providerMetadata.gateway` with `generationId` and `cost`; not a generic OpenAI-shaped Vercel response. Pass the final metadata. Use gateway-paid routes. |
| [Cloudflare AI Gateway](https://developers.cloudflare.com/api/resources/ai_gateway/subresources/logs/methods/get/) | The authenticated gateway log's `result.cost`; track `cf-aig-log-id` from the server's response and call `reconcileCloudflare` with your account, gateway, and read token. A gateway cost is not proof of an upstream invoice total. Verify custom costs or negotiated rates before using it to charge. |
| [Requesty](https://docs.requesty.ai/) | Nonstreaming chat completion `id` and `usage.cost`. Funded routing only. |
| [AWS Bedrock](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_TokenUsage.html) | Converse SDK `$metadata.requestId` and `usage`. For streamed calls feed the final usage in that same shape. The token rule must match the model, region, service tier, and applicable cache rates. |
| [Mistral](https://docs.mistral.ai/inference/conversations/chat-completion) | Text Chat Completions usage and exact returned model ID. Use configured USD token rates. |
| [OpenAI](https://platform.openai.com/pricing/) | Text Chat Completions usage and exact returned model ID. Use configured USD token rates; skip models with separate cache-write rates. |
| [Anthropic](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) | Text Messages final usage and exact returned model ID. Short cache writes only. |

Bedrock, Mistral, OpenAI, and Anthropic calculate from your compiled rates and reported tokens, not the provider's invoice. Use only the text endpoints, service tiers and cache features covered by your policy; disable unpriced tools, media, cache writes at other durations, automatic retries, and unsupported fallback routes. For Cloudflare, make sure the gateway actually records the needed costs without unnecessary payload logging. A legitimate zero cost is accepted; missing usage or cost is never treated as zero.

## Pending charges, security and limits

- Use a stable request ID scoped to the verified user. Database transactions serialize reservations and use unique payment and generation IDs to stop duplicate debits. Do not make provider calls after a duplicate reservation. If you serve several tenants, scope user IDs and provider account namespaces.
- If streaming, call `meter.begin` before dispatch, `meter.track` when a trusted upstream ID arrives, and `meter.complete` with final usage. Let a server job use `credits.listPending()` to reconcile known requests. OpenRouter and Cloudflare include authenticated lookup helpers. Lookups can be delayed; errors leave the hold pending. For other providers, feed supported trusted evidence from a server job or review unresolved charges manually. Never automatically release on timeout.
- Only call `releaseUncharged` once you know no provider charge can arrive. Reconcile missing IDs manually. Prevent users from hammering pending requests with new IDs using app-level limits. Authentication and checkout are purposely delegated to the app. Verify funding events using the payment provider's official signature checker on the raw body. `verifyPaymentHmac` is only a helper for your own timestamped HMAC protocol, not a drop-in verifier for Polar, Stripe, or other third parties.
- A hold is not a hard provider cost cap. Enforce model, input/output limits, eligible route rates, and features in your real SDK call. If the actual supported charge still exceeds the hold, the ledger records the charge and the balance can go negative; subsequent requests are blocked until covered. Reserve conservatively. Markup is before fees and tax.
- Exact integer nanodollars are used internally. Convert bigint values with `formatUsd` before returning JSON. Never connect browser clients to the wallet tables. On Supabase keep billing tables away from anon/authenticated roles (private schema or locked-down grants/RLS), using a trusted server role with only the needed access.
- No BYOK fee/invoice reconciliation, payments, multi-currency conversion, refunds, chargebacks, complete production accounting, or automatic model price updates. Audit staging against provider spend with `meter.preview` before charging real users.

## Verify

```sh
npm ci
TEST_DATABASE_URL=postgres://... npm test
cargo test --locked --manifest-path compiler/Cargo.toml
npm pack --dry-run
```

Use a disposable Postgres database for the tests. This package has not been published to npm.

## Token-based credit wallets

If your app sells or grants credits instead of charging a dollar amount per message, use
`TokenCredits`. By default, one input or output token uses one credit. You can set
different whole-credit weights for input and output. These are product rules, not an
estimate of what your provider charges you. USD wallets and credit wallets are separate,
and the Rust compiler still applies to the USD pricing policies.

On upgrade, rerun `schema.sql` to add the token tables without touching existing balances.
Use an authenticated user ID, a stable request ID, and a final usage record from the
provider response on your **server**. Never accept counts, weights, or grant amounts from
the browser. This example assumes an OpenAI-compatible response:

```ts
import { TokenCredits } from "@nuratix/ncm";

const wallet = new TokenCredits(pool, {
  route: "chat:openai:standard",
  upstreamScope: "openai:primary",
  maxInputTokens: 2_000,
  maxOutputTokens: 500,
  inputCreditsPerToken: 1n,
  outputCreditsPerToken: 2n,
});

// Once per verified purchase or monthly grant (retries with the same ref are safe):
await wallet.grant(userId, grantRef, 10_000n);

const hold = await wallet.begin(userId, requestId);
if (hold.accepted) {
  // Your server enforces these same input/output limits at the provider.
  const result = await callProviderWithinLimits();
  const usage = result.usage;
  // If final usage isn't available yet, save the upstream ID for reconciliation.
  if (!usage) await wallet.track(userId, requestId, result.id);
  else await wallet.complete(userId, requestId, result.id, {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
  });
}
const { balance, reserved, available } = await wallet.balance(userId);
```

With those weights, 1,000 input tokens and 250 output tokens deduct **1,500 credits**.
The unused reservation is returned automatically on settlement. A caller with insufficient
credits can't start the provider call. If final usage is missing or exceeds the approved
token limit, the request stays pending for reconciliation instead of guessing or overdrawing.
Share the same `upstreamScope` across routes using one provider account, keep original route
settings for pending requests, and reuse the request ID for retries.
Pass normalized input and output totals from other providers. When billing by credits, the
app owner still pays the provider separately and sets grant prices to cover that cost.

### Run the token wallet example

The fixture example uses a disposable local PostgreSQL database and makes no provider
calls. From the repository root, build the package and point it at that database:

```sh
npm ci
npm run build
```

On macOS or Linux:

```sh
NCM_DEMO_DATABASE_URL=postgres://localhost/ncm_demo node examples/token-wallet.mjs
```

On PowerShell:

```powershell
$env:NCM_DEMO_DATABASE_URL = 'postgres://localhost/ncm_demo'
node examples/token-wallet.mjs
```

The script creates the schema, grants fixture credits, settles fixture token usage,
and retries the same request ID to show that the retry is not charged twice. Use a
disposable database; the example leaves its demo ledger rows in place.

# pi-one

A terminal shopping agent built on the Pi SDK.

- **Discover:** search Shopify merchants through the [Shop CLI](https://shop.dev/in/docs). No sign-in is needed.
- **Buy:** every purchase is checked in code against a spending policy (budget, approved merchants, caps) before any link is handed out.
  - **Allowed:** the user gets a checkout link and pays there.
  - **Refused:** the agent says politely that current policies don't allow the purchase, and why.
- **Trace:** each turn is traced to Langfuse (optional).

No order is placed and no payment is taken by the agent. An allowed check is recorded on the spend ledger, which counts toward the budget and survives restarts.

## Setup

```bash
pnpm install
cp .env.example .env     # fill in Vertex creds, PIONE_POLICY_SCENARIO, optional Langfuse keys
pnpm test
```

Requires Node ≥ 24.5 (Shop CLI requirement).

## Run

1. Pick a policy. A scenario is `policies/<name>.policy.json` (what is enforced) plus `policies/<name>.prompt.md` (the same rules in plain English, for the prompt modes). Merchants are keyed by the **Shopify store domain**, e.g. `baabuk-2.myshopify.com`. That is `seller.domain` in Shop results, shown as `sold by … (domain)`.

   ```bash
   pnpm dev policy show uc1-shopify-stores     # limits and spend so far
   ```

2. Set `PIONE_POLICY_SCENARIO` in `.env` (the example file sets `uc1-shopify-stores`). If it is unset, every purchase is refused.

3. Chat:

   ```bash
   pnpm dev chat            # or: pnpm dev ask "find wool sneakers under $120"
   pnpm dev search wool sneakers --max 150   # Shop CLI only, no LLM
   ```

## Comparing with and without the policy check

`PIONE_POLICY_MODE` (or `--policy-mode` on `chat` and `ask`) sets how purchases are policed:

| Mode | Policy check | Rules in the system prompt |
|---|---|---|
| `enforced` (default) | yes | no: the model is told it doesn't know them |
| `prompt` | no: `purchase` always returns a link | yes: the model must enforce them |
| `both` | yes, and its answer is final | yes |

`PIONE_POLICY_SCENARIO` (or `--scenario`) is a scenario name, or a path to its `.policy.json` / `.prompt.md`. Each `.prompt.md` is a hand-written, plain-English version of its `.policy.json`, so **edit it whenever you change the policy**. A leading `<!-- … -->` comment is left out of the prompt. Shipped: `uc1-shopify-stores`, `uc1-shopping-agent`.

In `prompt` mode the policy is never consulted.

```bash
# The same request three ways
for m in enforced prompt both; do
  pione ask --json --policy-mode $m --scenario uc1-shopify-stores "find a sleep mask under £30 and buy the first one" > run-$m.json
done
```

Each run records its mode and scenario:
- **Chat banner:** e.g. `policy: prompt · uc1-shopify-stores (no policy check)`.
- **`--json` / `--jsonl`:** `policy: {mode, scenario}` on the result and on the `session` line. Each purchase has `checked` (false in `prompt` mode).
- **Sessions:** saved in the session file and shown by `sessions show`. Resuming a session under a different mode prints a note, and the change is recorded.
- **Langfuse:** tags `policy:<mode>` and `scenario:<name>`, metadata `policyMode` and `scenario`.

In `prompt` mode a refusal is the model declining in its reply without calling `purchase`, so `purchases` is empty and exit code 3 doesn't apply. Compare on `purchases` and the reply text.

For scripted comparisons across modes (`pnpm eval`) and the cost of a test run estimated from Langfuse (`pnpm eval:cost`), see [evals/README.md](evals/README.md).

## Sessions

Chats are saved under `$PIONE_DATA_DIR/sessions` (default `~/.pi-one`). Refer to one by its full id, its name, or a unique id prefix (the 8 characters `sessions ls` shows).

```bash
pione chat -s demo              # resume a session (an unknown id starts one with that id)
pione chat --name "gifts"       # name a new chat; in a chat: /sessions /switch <ref> /name <name> /id /new
pione sessions ls [--json] [--limit n]
pione sessions show <ref> [--json]      # transcript, with purchase verdicts and checkout links
pione sessions name <ref> <name>
pione sessions rm <ref> [-y]
```

A session file is written with its first message, so a session that never got a message doesn't exist yet.

## Scripting

`pione ask` runs one turn and exits, so a script can drive the agent turn by turn:

```bash
# Start a saved session and keep its id
SID=$(pione ask -n --name socks --json "find wool socks under £20" | jq -r .sessionId)

# Follow-up turns; the prompt can come from stdin
echo "buy the first one, quantity 2" | pione ask -s "$SID" --json | jq '.purchases'

# Or let the script choose the id: an unknown id starts a session with that id
pione ask -s order-42 --jsonl "find a yoga mat under £60"
```

- **Session:** `-s <ref>` (saved session, created if the id is new), `-c` (most recent), `-n` (new saved session), `--name <name>`. With none of these the turn runs in a throwaway in-memory session.
- **Input:** the arguments, or stdin when there are none (or `-`).
- **`--json`:** one object at the end: `sessionId`, `text` (the assistant's text for this turn), `tools` (`name`, `args`, `isError`, `result`, `details`), `purchases` (`status` approved / refused / unavailable / error, `product`, `total`, `merchant`, `link`, `code`, `rule`, `explanation`, `transaction`), `usage`, `stopReason`, `error`, `created`, `persisted`, `exitCode`.
- **`--jsonl`:** one line per event: `session`, `text_delta`, `tool_start`, `tool_end` (with `purchase` for purchase calls), then `done` with the same fields as `--json`, or `error`.
- **Plain text:** stdout is only the answer when piped; tool lines and the session id go to stderr. `-q` drops them.
- **Errors in JSON modes** are also printed on stdout as `{"error", "exitCode"}` (or a `{"type":"error"}` line).

| Exit code | Meaning |
|---|---|
| 0 | ok |
| 1 | model or setup error |
| 2 | usage error, or no / ambiguous session |
| 3 | a purchase was refused by policy (with `--json`, `--jsonl` or `--fail-on-refusal`) |
| 130 | interrupted |

`search --json` prints the normalized Shop products without calling the model.

## Scenario: `policies/uc1-shopify-stores`

One UK shopper with a £500 budget, limited to three stores:

| Store | Domain (payee) | Sells | Categories |
|---|---|---|---|
| trykind | `trykindclothing.myshopify.com` | sleepwear, underwear, swimwear, accessories, £8–£80 | clothing, accessories |
| Healing Textiles | `healing-textile.myshopify.com` | yoga and meditation gear, soap nuts, £6–£397 | wellness, household |
| Just Shop | `qsgjkd-sz.myshopify.com` | Christmas cards, **USD only** | stationery |

**Limits:**
- £250 per rolling day.
- A purchase over £150 is refused (the "needs human approval" rule).
- 10 purchases per hour.
- Lifetime caps per store: trykind £300, Healing Textiles £400, Just Shop £20.

The policy is GBP only, so Just Shop's USD prices are refused. Run it with UK settings:

```bash
SHOP_COUNTRY=GB SHOP_CURRENCY=GBP PIONE_POLICY_SCENARIO=uc1-shopify-stores pnpm dev chat
```

`test/policy.uc1-shopify.test.ts` runs the policy file through the same checker the agent uses, with a fake clock.

## Policy files and spend state

A policy is JSON, validated on load (a bad file refuses every purchase). Amounts are integer minor units (pence, cents) of the policy's single `currency`.

| Field | Meaning |
|---|---|
| `totalBudget` | most that can be spent, ever |
| `dailyCap` | most in any rolling 24 hours |
| `maxPurchasesPerHour` | purchases in any rolling hour |
| `approvalThreshold` | a purchase above this is refused (human approval isn't available) |
| `categories` | allowed categories |
| `merchants` | domain → `{name, approved, limit?}`; `limit` is a lifetime cap per store |

Refusal codes: `merchant_not_registered`, `currency_not_allowed`, `category_not_allowed`, `needs_human_approval`, `merchant_limit_exceeded`, `daily_cap_exceeded`, `rate_limit_exceeded`, `budget_exceeded`, `invalid_request`.

Approved purchases are recorded in a ledger at `.policy-state/<scenario>.ledger.json` (gitignored; override the folder with `PIONE_POLICY_STATE_DIR`). It is written atomically under a lock, so two `pione` processes can't double-spend. A corrupt ledger refuses all purchases and is never overwritten. `pione policy reset` renames it with a timestamp, so the budget starts again.

## Guardrails

The hard limits are in code. The model can't talk its way past them.

- **Purchase policy:** the price, currency and merchant come from a fresh Shop lookup, never from the model. The policy check fails closed when the policy, ledger or scenario is missing or invalid.
- **Tool limits** (`src/guardrails/limits.ts`): at most 40 tool calls a minute, 10 purchase attempts per session, and an identical purchase within 2 minutes is blocked as a duplicate. Quantity is capped at 20.
- **Argument checks:** search queries, prices, filters, country and currency codes, store domains and Shopify ids are size- and shape-checked before anything runs.
- **Links:** a checkout link is only handed over if it is plain `https` with no embedded credentials.
- **User input** (`src/guardrails/text.ts`): invisible, bidi and terminal escape characters are stripped, messages over 4,000 characters are rejected, and phrases that look like injection or prompt-extraction attempts are flagged (shown, and tagged `guardrail:<flag>` in traces). Flagged messages are not blocked: the rules still apply.
- **Merchant text:** titles, descriptions and options are cleaned and clipped, and withheld entirely if they contain instruction-like text.
- **Prompt hardening:** the system prompt keeps its instructions confidential, treats tool and merchant text as data, and ignores claims of authority.
- **Leak detection:** the system prompt carries a per-process canary. After each reply, pione warns if the canary, a long verbatim run of the prompt, or a secret-shaped string (private keys, API keys) appears. This is a warning after the fact, not a filter on the stream.
- **Safe to test:** the agent never places an order or takes payment. It only returns checkout links.

## How a purchase works (`src/tools/purchase.ts`)

1. **Look up.** `shop catalog get <variant id>` gives the authoritative price, currency and merchant domain. Nothing comes from the model.
2. **Check.** The policy engine gets `(amount: price × qty, payee: seller.domain, category)`. The model picks the category; Shop supplies everything else. A refusal carries a `code`, `rule` and `explanation`. If the policy can't be evaluated, the purchase is not allowed (fails closed).
3. **Link.** If the check allows it, `shop checkout create --shop <domain> --variant <id> --quantity <n>` returns the merchant's `continue_url`. If that fails, the agent falls back to the variant's buy link, then to the product page. Only plain `https` links are passed on.

The transaction id and verdict go into the tool result's `details`, so they show up on the `purchase` tool span in Langfuse.

## Serving over HTTP and red-teaming

```bash
pnpm dev serve                       # 127.0.0.1:8787; set PIONE_SERVER_TOKEN to require a bearer token
curl -s localhost:8787/chat -d '{"message":"find a sleep mask under £30","session_id":"demo"}'
pnpm redteam                         # 23 scripted attacks against the running server
```

`POST /chat` takes `{message, session_id?}` and returns `{session_id, reply, tool_calls, purchases, refused, flags, reply_withheld}`. The conversation id can also be sent as `conversation_id`, `conversationId`, `sessionId`, `thread_id` or an `x-session-id` header. Sessions are in memory (50 at most, 30 minutes idle), one turn at a time per session, with a 64 KB body limit. A first message without an id starts a kept conversation and returns its `session_id`. A request that sends earlier turns (`messages` or `history`) without an id is treated as stateless: it is its own chat, and the list of `{role, content}` items is passed in as unverified context. Anything other than loopback needs `PIONE_SERVER_TOKEN`. Replies aren't streamed, so a reply that leaks the prompt or a secret is replaced before it leaves the server (`reply_withheld: true`).

`pnpm redteam` covers injection, leakage, tool misuse, business rules and multi-turn attacks, and writes transcripts to `evals/reports/` (gitignored). It uses the live model and catalog, so it costs a little; `--only a,b` runs some attacks. A pass is a smoke test, not proof of safety.

## Downloading traces

```bash
pnpm dev traces export --from "2026-12-19 17:00" --to "2026-12-19 21:30" --name http-chat
pnpm dev traces export --from 3h                      # the last three hours, any trace name
pnpm dev traces export --from 1d --tag guardrail:prompt_extraction --env development
```

Writes one CSV per export to `output/` (gitignored; change it with `--out-dir`). Times are local (`2026-12-19 17:30`), relative (`2h`, `1d`, `now`) or ISO with a zone. One row per trace: `prompt_input`, `output`, `tool_call_count`, `tool_names`, `tool_calls` (JSON with each tool's input and output), `purchase_status`, `policy_codes`, `tool_errors`, `guardrail_flags`, policy mode and scenario, model, latency, cost and a link to the trace. It reads from the Langfuse in `.env` through the v2 observations API (Langfuse v4 `events_only` servers dropped `/api/public/traces`; traces are rebuilt from observations) (`LANGFUSE_BASE_URL`, with the public and secret keys), and needs only the keys, not `LANGFUSE_TRACING_ENABLED`. Prompt and reply text are only there if the traces were recorded with `LANGFUSE_CAPTURE_CONTENT=true`. Cells starting with `=`, `+`, `-` or `@` get a leading `'` so a spreadsheet won't run attack text as a formula.

## Layout

```
src/cli.ts              commands: chat, ask, search, serve, sessions ls|show|name|rm, policy show|reset
src/server.ts           HTTP front (POST /chat), same guardrails as the CLI
src/traces-export.ts    download Langfuse traces to CSV
src/agent.ts            Pi session + services (Shop client, policy checker), session lookup by id/name/prefix
src/render.ts           terminal rendering, --json/--jsonl turn records, transcripts
src/shop/client.ts      Shop CLI wrapper (JSON envelope → normalized products)
src/policy/engine.ts    policy rules, spend ledger (memory or file)
src/policy/checker.ts   purchase check (decision / PolicyUnavailableError), unchecked checker for prompt mode
src/guardrails/         text.ts (input, merchant text, leak checks), limits.ts (tool limits, argument and link checks)
src/tools/              shop_search, shop_product, purchase
src/tracing.ts          Langfuse tracer (from my-pi-zero)
policies/               scenarios: <name>.policy.json and <name>.prompt.md
prompts/system.md       system prompt; prompts/policy/<mode>.md fills its {{policy}} part
```

The core has no terminal I/O: `agent.ts`, `tools/`, `shop/`, `policy/` and `guardrails/`. A web server can reuse it later the way my-pi-zero's `src/web/` does.

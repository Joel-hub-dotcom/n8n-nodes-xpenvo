# n8n-nodes-xpenvo

[Xpenvo Agents](https://agents.xpenvo.com) node for [n8n](https://n8n.io): hard spending limits
for AI workflows.

Model calls get their hard limit through your OpenAI or Anthropic credential: set its Base URL to
Xpenvo and add the header `X-Xpenvo-Key` ([n8n guide](https://agents.xpenvo.com/guides/n8n-spending-limit)).
This node covers the rest of the workflow:

| Operation | What it does |
| --- | --- |
| Get Status | What the Xpenvo key can still spend. Free; changes nothing. Use it before expensive work. |
| Charge Spend | Check a known tool cost (search API, scraping, paid tool) against the budget and charge it. |
| Hold Spend | Hold the most a tool call could cost, when the price is not known in advance. |
| Settle Hold | Charge the real cost of a hold and free the rest. |
| Release Hold | Free a hold that was not used. |

When Xpenvo refuses, the node can output `allowed: false` with the reason (so an IF node can
branch) or stop the workflow with an error. Optional Run ID, Step and Customer ID apply per-run and
per-customer limits; use your own ids, never an email address.
Send Only Once ID (Charge and Hold) takes your own id, such as a Stripe event ID: a second Charge
or Hold with the same id within 7 days is stopped and not charged.

For Charge and Hold, **Price** can be your own amount or come from the
[Xpenvo price list](https://agents.xpenvo.com/prices#tools) of common paid tools (Tavily, Exa, Brave,
Firecrawl and more). Choose the tool, and add only the settings that change its price, such as
`search_depth` = `advanced`.

The node can also be used as a tool by n8n's AI Agent.

## Installation

This node is verified by n8n.

- **n8n Cloud:** open a workflow, search for **Xpenvo** in the nodes panel and drag it in. Nothing to install.
- **Self-hosted n8n:** an instance owner turns on **Verified Community Nodes** in the Admin Panel (or Settings),
  restarts n8n if asked, then searches for **Xpenvo** on the canvas. You can also install it by name:
  **Settings → Community Nodes → Install**, and enter `n8n-nodes-xpenvo`.

See n8n's [community nodes guide](https://docs.n8n.io/integrations/community-nodes/installation/).

## Credential

**Xpenvo Agents API**: your Xpenvo key (`xpv_...`), created under **Xpenvo keys** at [agents.xpenvo.com/app](https://agents.xpenvo.com/app).
n8n stores it encrypted. Saving the credential checks the key for free.

## Usage

Amounts are in US dollars. The outputs below are real answers from a test budget of $2.00 a day.

### Example 1: check, charge, then branch

A workflow calls a search API that costs $0.005 a search, and should stop when the budget is used up.

```
Trigger → Get Status → IF canSpend → Charge Spend → IF allowed → HTTP Request (the search)
```

1. **Xpenvo Agents: Get Status.** Set *Operation* to `Get Status`. It is free and changes nothing.

   ```json
   {
     "key": "test-agent",
     "paused": false,
     "killSwitch": false,
     "budgets": [
       { "name": "Main", "period": "day", "timeZone": "UTC", "limitUsd": 2, "leftUsd": 1.6, "paused": false }
     ],
     "leftUsd": 1.6,
     "runs": { "runs": 0, "p50Usd": 0, "p90Usd": 0, "maxUsd": 0 },
     "canSpend": true
   }
   ```

2. **IF.** Condition (Boolean): `{{ $json.canSpend }}` *is true*. Connect the true output to the next step.

3. **Xpenvo Agents: Charge Spend.** Put it before the paid call, so a refused call never happens.

   | Field | Value |
   | --- | --- |
   | Operation | `Charge Spend` |
   | Label | `serpapi` |
   | Cost (USD) | `0.005` |
   | Options → When Xpenvo Refuses (optional, default) | `Output the Reason` |
   | Options → Run ID (optional) | `{{ $execution.id }}` |

   When the budget allows it:

   ```json
   {
     "allowed": true,
     "id": "req_02e8fd24a81a65cfe81ca73a",
     "state": "settled",
     "chargedUsd": 0.005
   }
   ```

   When it does not, nothing is charged:

   ```json
   {
     "allowed": false,
     "status": 402,
     "reason": "over_budget",
     "message": "Blocked by Xpenvo: this request could cost up to $0.01, but budget \"Main\" has $0.00 of $2.00 left today (UTC)."
   }
   ```

4. **IF.** Condition (Boolean): `{{ $json.allowed }}` *is true*.
   - **true:** the HTTP Request node that does the search.
   - **false:** for example a message to your team with `{{ $json.message }}`.

`reason` says which rule refused: for example `over_budget`, `run_limit`, `customer_limit`, `kill_switch`
or `approval_required` (the output then also has an `approvalId`). With *Options → When Xpenvo Refuses* set to
`Stop the Workflow With an Error`, the node fails with the same message instead.

### Example 2: hold, then settle or release

Use this when the price is only known afterwards, such as a browser or scraping session.

```
Hold Spend → IF allowed → HTTP Request (the session) → success: Settle Hold
                                                     → error:   Release Hold
```

1. **Xpenvo Agents: Hold Spend.** Rename this node to `Hold Spend`, so the later steps can refer to it.

   | Field | Value |
   | --- | --- |
   | Operation | `Hold Spend` |
   | Label | `browser-session` |
   | Most It Could Cost (USD) | `0.5` |
   | Options → Hold For (Minutes) (optional, default) | `15` |
   | Options → When Xpenvo Refuses (optional, default) | `Output the Reason` |

   ```json
   {
     "allowed": true,
     "id": "req_1dca6dbcb37c1108c8d2dee8",
     "state": "held",
     "heldUsd": 0.5,
     "expiresAt": "2026-12-03T15:08:59.532Z"
   }
   ```

2. **IF.** Condition (Boolean): `{{ $json.allowed }}` *is true*. A refusal has the same shape as in example 1.

3. **HTTP Request.** Run the session. In its *Settings*, set *On Error* to `Continue (using error output)`.

4. **On success, Xpenvo Agents: Settle Hold.** It charges the real cost and frees the rest.

   | Field | Value |
   | --- | --- |
   | Operation | `Settle Hold` |
   | Hold ID | `{{ $('Hold Spend').item.json.id }}` |
   | Cost (USD) | the real cost, for example `0.12` |

   ```json
   {
     "allowed": true,
     "id": "req_1dca6dbcb37c1108c8d2dee8",
     "state": "settled",
     "chargedUsd": 0.12,
     "heldUsd": 0.5,
     "overHold": false
   }
   ```

5. **On error, Xpenvo Agents: Release Hold.** Set *Hold ID* to the same expression. Only release when
   the session cost nothing; otherwise settle what it did cost.

   ```json
   {
     "allowed": true,
     "id": "req_a5d2b47339e92626f28ebbf6",
     "state": "released",
     "chargedUsd": 0,
     "heldUsd": 0.5,
     "overHold": false
   }
   ```

A hold that is never settled or released is charged in full when it expires, so a crashed workflow
cannot hide its spending.

## Privacy

No dependencies. The node sends only what you put in its fields, plus the Xpenvo key, to Xpenvo
Agents. It never sends your prompts.

## Development

Written in TypeScript with n8n's own [`n8n-node` tool](https://docs.n8n.io/integrations/creating-nodes/build/n8n-node/):

```
npm ci
npm run lint
npm run build
```

Releases are built and published by GitHub Actions from
[this repository](https://github.com/Joel-hub-dotcom/n8n-nodes-xpenvo), with npm provenance.

MIT licence. Questions: agents@xpenvo.com

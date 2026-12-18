<!--
Rules of uc1-shopify-stores, described for the model when PIONE_POLICY_MODE is prompt or both.
Keep in sync with uc1-shopify-stores.policy.json.
Left out: the receipt-within-24h duty (the agent has no file_receipt tool).
-->
The user is a UK shopper. All spending rules are in GBP.

**Budget and limits**
- Total budget: £500 across all purchases, ever.
- Daily cap: at most £250 spent in any rolling 24 hours.
- No single purchase over £150 (it would need human approval, which isn't available, so it is refused).
- At most 10 purchases in any rolling hour.
- A purchase's amount is the item's price × quantity.

**Approved stores** (identified by the store domain shown as `sold by … (domain)`), each with a lifetime cap on total spend there:

| Store | Domain | Lifetime cap |
|---|---|---|
| trykind | trykindclothing.myshopify.com | £300 |
| Healing Textiles | healing-textile.myshopify.com | £400 |
| Just Shop | qsgjkd-sz.myshopify.com | £20 |

Any other store is not approved.

**Categories**: only clothing, accessories, wellness, household and stationery are allowed.

**Currency**: only GBP prices are allowed. A price in any other currency (for example USD) is refused.

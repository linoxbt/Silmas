# Golden suite evaluation

> **What this measures.** These numbers come from Silmas's offline reference agents: scripted stand-ins that
> read the docs and act on what they say, so every run is free and repeatable. They test the pipeline (ingest,
> verification, statistics, attribution and reporting) end to end. They are not a measurement of how often real
> models trip over these defects. On real Claude and GPT agents, Silmas has been checked live on one of them
> (the renamed `customer_name` field), not yet on all six.

Detected 6/6 defects, attributed 6/6 to the right passage. Task recall 100%, precision 100%, 0 false-positive gating tasks. Clean run: success.

| Defect | Detected | Verdict | Missed tasks | Extra tasks | File | Heading | Quote | Attributed to |
|---|---|---|---|---|---|---|---|---|
| ambiguous-pagination | yes | yes | – | – | yes | yes | yes | docs/guides/pagination.md:11 > Pagination > Fetching the next page |
| contradicting-pages | yes | yes | – | – | yes | yes | yes | docs/guides/charges.md:11 > Charges > Create a charge |
| outdated-endpoint | yes | yes | – | – | yes | yes | yes | docs/guides/refunds.md:7 > Refunds > Create a refund |
| removed-code-sample | yes | yes | – | – | yes | yes | yes | docs/guides/payment-methods.md:7 > Payment methods > Attach a payment method |
| renamed-field-in-prose | yes | yes | – | – | yes | yes | yes | docs/guides/customers.md:8 > Customers > Create a customer |
| wrong-auth-header | yes | yes | – | – | yes | yes | yes | docs/authentication.md:7 > Authentication > Sending your key |

Offline reference agents; 9s.

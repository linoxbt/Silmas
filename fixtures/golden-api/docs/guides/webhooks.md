# Webhooks

Acme sends events to your server when things happen, such as a charge succeeding.

## Register an endpoint

Register a URL with `POST /v1/webhook_endpoints`, listing the events you want in `events`. Supported events
are `charge.succeeded`, `charge.failed`, `refund.created` and `invoice.paid`.

The response includes a `secret` that you use to verify webhook signatures.

# Pagination

List endpoints such as `GET /v1/invoices` and `GET /v1/customers` return results in pages.

## Page size

Set `limit` (1 to 100, default 10) to control how many items a page holds.

## Fetching the next page

Every page includes `has_more` and `next_cursor`. When `has_more` is `true`, request the next page by
passing the `next_cursor` value as the `cursor` query parameter:

```http
GET /v1/invoices?limit=10
GET /v1/invoices?limit=10&cursor=cur_page2
```

Keep requesting pages until `has_more` is `false`. Do not build cursors yourself; they are opaque.

## Filtering invoices

`GET /v1/invoices` accepts `customer` to return only one customer's invoices.

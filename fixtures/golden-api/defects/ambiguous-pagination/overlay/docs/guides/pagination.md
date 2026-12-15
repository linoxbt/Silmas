# Pagination

List endpoints such as `GET /v1/invoices` and `GET /v1/customers` return results in pages.

## Page size

Set `limit` (1 to 100, default 10) to control how many items a page holds.

## Fetching the next page

Every page tells you whether more results exist. Follow the pagination information in the response to
continue.

## Filtering invoices

`GET /v1/invoices` accepts `customer` to return only one customer's invoices.

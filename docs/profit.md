# Profit dashboard

The **Profit** dashboard charts the business's monthly profit from Zoho
Books' own Profit and Loss report:

- Gross profit margin by month: gross profit ÷ operating income
- Net profit margin by month: net profit ÷ operating income
- Net profit by month, in rand excl VAT

## Where the figures come from

`MonthlyProfitAndLoss` (`backend/schemas/profitAndLoss.keel`) holds one row
per calendar month, copied from `GET /books/v3/reports/profitandloss` for that
month. This app doesn't hold operating expenses, so net profit can only come
from the books. These are the accounts' own figures, on the org's basis
(accrual unless Zoho is set to cash). They will not match the per-product
estimates on price lists, which use weighted-average landed cost and target
ad spend.

Margins on the charts are declared measures (`grossMargin`, `netMargin`):
total profit ÷ total revenue for whatever months fall in a bucket. They are
never an average of monthly percentages.

## Syncing

- **Nightly** (`ScheduledSyncProfitAndLoss`, 6am): this month and the two
  before it, because late bills, freight allocations and journals keep
  moving recent months after they close. 3 Zoho calls.
- **On demand** (Sales space → *Sync profit and loss*): the last 24 months.
  Use it for the first import, or after correcting an older month in Zoho.
  24 Zoho calls.

Both use the Zoho quota shared with the Takealot integration. If the daily
limit is hit, the run keeps the months it has read and leaves the rest as they
were.

The app's Zoho client needs the `ZohoBooks.reports.READ` scope.

## Access

Profit figures are restricted to the **Administrator** role: the model, the
syncs and the dashboard's data. Operators, the warehouse team included, can't
see them.

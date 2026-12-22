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

Margins on the charts are declared measures (`grossMarginPercent`,
`netMarginPercent`): total profit × 100 ÷ total revenue for whatever months
fall in a bucket. They are never an average of monthly percentages. They are
in percent (45.9), not a ratio (0.459), because the Console prints point labels
and tooltips in SI notation whatever the axis format, so a ratio reads as
"459m".

## Syncing

Every sync reads **every month since the books began** (January 2021,
`PROFIT_AND_LOSS_FIRST_MONTH` in `backend/lib/profitAndLossHelpers.ts`), so a
late bill, freight allocation or journal in any month shows up the next day.

- **Nightly** (`ScheduledSyncProfitAndLoss`, 6am).
- **On demand** (Sales space → *Sync profit and loss*), for the first import
  or to see a correction made in Zoho today.

The cost is one Zoho call per month: 72 at the end of 2026, growing by 12 a
year, from the quota shared with the Takealot integration. Zoho's report API
has no multi-period form (`compare_with` is rejected), so it can't be done in
fewer calls. If the daily limit is hit, the run keeps the months it has read
and leaves the rest as they were.

Zoho also caps the org at 100 calls a minute (shared with the Takealot
integration) and blocks it for a while past that (429, code 43). So the sync:

- reads one calendar year per flow step (at most 12 calls), so no step comes
  near its timeout and a finished year is never read twice in a run;
- leaves a second between calls (at most 60 a minute);
- retries a year that fails, after 1, 2, 3 and then 4 minutes, which waits a
  per-minute block out.

The app's Zoho client needs the `ZohoBooks.reports.READ` scope.

## Charts

Leave the x-axis `format` empty on time-series charts. The Console labels
months itself, and Vega reads any x-axis format as a number format, so a date
format such as `%b %Y` is invalid and the chart draws nothing.
`backend/lib/chartConfig.test.ts` checks this for every chart.

## Access

Profit figures are restricted to the **Administrator** role: the model, the
syncs and the dashboard's data. Operators, the warehouse team included, can't
see them.

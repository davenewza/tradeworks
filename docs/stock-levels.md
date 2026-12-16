# Stock levels over time

The **Stock levels** dashboard charts how much stock we hold week by week: a
year of history, and half a year of projection from the sales estimate and the
purchase orders on the way. It complements the stock grid (see
[stock-cover.md](stock-cover.md)), which shows where each product stands today.

## Where to find it

- **Dashboards → Stock levels**: two charts, each with an **Actual** line and a
  **Projected** line.
  - **Stock on hand by week (units)**
  - **Stock value by week (landed cost)**
- Filter by **Brand**, **Supplier**, **ABC class** or **SKU**. Filtered to one
  SKU, the chart is that product's own stock line, with its orders showing as
  jumps in the projection. Left wide, value is the more useful chart: units of
  different products don't add up to much.
- **Inventory → Rebuild stock levels** redraws the charts on demand. It makes
  no Zoho calls.

## What the lines mean

Each point is the stock at the **end of that week** (weeks run Monday to
Sunday).

**Actual**

- The week in progress is today's stock, as last read from Zoho.
- From the first night this ran, each week keeps the last reading taken in it.
  These are real figures.
- Weeks from before then are **estimated** by walking back from the first
  reading: add back the units sold in the following week, take off the units
  on supplier bills dated in it. Returns, write-offs and stock takes aren't in
  our data, so the estimate drifts the further back it goes. A product whose
  supplier's bills haven't been imported shows no past deliveries at all, only
  a line falling with sales.
- A week the nightly sync missed is estimated the same way, from the reading
  after it.

**Projected**

- Starts on today's stock.
- Each week takes off the product's estimated sales (the monthly estimate ÷
  52/12). It never sells stock that isn't there: a product that runs out
  stays at zero until an order arrives.
- Each purchase order line with units on the way is added in the week it is
  expected: the order's expected delivery date, or failing that its order date
  plus the supplier's lead time (60 days if the order has no supplier).
- An order that is overdue, or due later this week, is shown arriving next
  week. One due more than 26 weeks out isn't shown.

**Value** is units × the product's *current* weighted landed cost, on every
point, so the line ends on the Stock cover dashboard's "Stock value on hand".
Negative stock and products with no bills count for nothing, as they do there.
When a cost changes the whole line is restated: it shows what past stock would
be worth now, not what was paid for it then.

## Reading a rolled-up projection

A brand's projected line can look healthy while one of its products runs dry:
the others carry the total. The stock grid's cover status is still what flags
individual products.

## How it's built

`StockLevel` (`backend/schemas/stockLevels.keel`) holds one row per product per
week per kind, for the window only. `ScheduledSyncStock` rebuilds the whole
table each night, after it has refreshed stock, estimates and purchase orders;
`RebuildStockLevels` does the same on demand. The logic is in
`backend/lib/stockLevelHelpers.ts`.

Three rules for anyone changing the charts:

1. **Plot at week granularity.** The rows are weekly levels, not movements. A
   monthly chart would add four or five weeks of stock together.
2. **Always split or filter by kind.** The week in progress has both an Actual
   and a Projected row, so the two lines meet. Summed together they count this
   week twice.
3. **Don't replace the table with a running total over movements.** Cube's
   `runningTotal` only counts rows inside the chart's date range, so the line
   loses its opening balance as the window moves, and it restarts from zero
   for each series when split by kind.

Only active products with a stock reading get new rows. A product that is
deactivated keeps the readings it has until they leave the window.

import { StockLevelKind, useDatabase } from '@teamkeel/sdk';
import { sql } from 'kysely';
import { formatDay, round2 } from './cumulativeSalesHelpers';

// Stock level over time: the weekly series behind the Stock levels dashboard.
// The model's comment in schemas/stockLevels.keel says what the rows mean and
// why they are stored; this file builds them. See docs/stock-levels.md.

// Weeks of history before the week in progress, and weeks of projection after
// it. StockLevel holds exactly this window and the charts plot all of it.
// A year back matches the window the sales estimate is measured over; half a
// year forward covers a 60-day lead time three times over.
export const STOCK_LEVEL_WEEKS_BACK = 52;
export const STOCK_LEVEL_WEEKS_FORWARD = 26;

// Lead time assumed for a purchase order with no expected delivery date and
// no supplier to take one from. The same default Supplier.leadTimeInDays has.
export const DEFAULT_LEAD_TIME_DAYS = 60;

// The sales estimate is per month; the series is per week.
const WEEKS_PER_MONTH = 52 / 12;

// Rows written per INSERT: 8 bound columns each, far inside Postgres's 65535
// parameter cap.
const INSERT_CHUNK = 500;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

type Database = ReturnType<typeof useDatabase>;

// A product the series is built for.
export interface StockLevelProduct {
    productId: string;
    // Product.stockAvailable: today's physical stock.
    stockAvailable: number;
    // Units a month, or null when the product has no estimate.
    estimatedMonthlySale: number | null;
    // Current weighted landed cost per unit, or null when it has none.
    unitCost: number | null;
    // An inactive product gets no new rows; the readings it already has stay
    // until they leave the window, so deactivating a product doesn't rewrite
    // the history of the brand it belongs to.
    isActive: boolean;
}

// Units of one product in one week: sold, or received on supplier bills.
export interface WeeklyQuantity {
    productId: string;
    // The week's Monday, 'YYYY-MM-DD'.
    weekKey: string;
    quantity: number;
}

// Units still to arrive on one purchase order line.
export interface ExpectedReceipt {
    productId: string;
    quantity: number;
    expectedDeliveryDate: Date | null;
    orderDate: Date | null;
    // The order's supplier's lead time, when it has a supplier.
    leadTimeInDays: number | null;
}

// An Actual row already stored from a real reading.
export interface RecordedLevel {
    productId: string;
    weekKey: string;
    units: number;
}

// One StockLevel row.
export interface StockLevelPoint {
    productId: string;
    kind: StockLevelKind;
    weekStart: Date;
    weekKey: string;
    units: number;
    value: number;
    isEstimated: boolean;
}

export interface StockLevelInputs {
    products: StockLevelProduct[];
    sales: WeeklyQuantity[];
    receipts: WeeklyQuantity[];
    expected: ExpectedReceipt[];
    recorded: RecordedLevel[];
}

// ─── Calendar helpers ───────────────────────────────────────────────────────
// All in UTC, as the worm's are: the dates here are calendar days with no
// timezone, and local accessors would shift them west of Greenwich.

// The Monday of the date's week — the same week Postgres's date_trunc('week')
// and Cube's week granularity use.
export function weekStartOf(date: Date): Date {
    const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const sinceMonday = (day.getUTCDay() + 6) % 7;
    return new Date(day.getTime() - sinceMonday * MS_PER_DAY);
}

export function addDays(date: Date, days: number): Date {
    return new Date(date.getTime() + days * MS_PER_DAY);
}

export function addWeeks(date: Date, weeks: number): Date {
    return addDays(date, weeks * 7);
}

// The window as of `today`: every week of history oldest first, ending with
// the week in progress, then the weeks of projection after it.
export function stockLevelWeeks(today: Date): { history: Date[]; future: Date[] } {
    const current = weekStartOf(today);
    return {
        history: Array.from({ length: STOCK_LEVEL_WEEKS_BACK + 1 }, (_, i) =>
            addWeeks(current, i - STOCK_LEVEL_WEEKS_BACK),
        ),
        future: Array.from({ length: STOCK_LEVEL_WEEKS_FORWARD }, (_, i) => addWeeks(current, i + 1)),
    };
}

// ─── Building the series ────────────────────────────────────────────────────

// Capital in a number of units. Negative stock holds none, matching the
// Product.stockValue measure this line has to end on.
export function stockValue(units: number, unitCost: number | null): number {
    if (units <= 0 || unitCost === null || unitCost <= 0) return 0;
    return round2(units * unitCost);
}

// When a purchase order line's units are expected: the order's own date if it
// gives one, else its order date plus the supplier's lead time, else a lead
// time from today.
export function expectedArrival(receipt: ExpectedReceipt, today: Date): Date {
    if (receipt.expectedDeliveryDate) return receipt.expectedDeliveryDate;
    const leadTime = receipt.leadTimeInDays ?? DEFAULT_LEAD_TIME_DAYS;
    return addDays(receipt.orderDate ?? today, leadTime);
}

// NUL can't occur in an id or a date, so it joins the two with no chance of
// two different pairs colliding on one key.
const pairKey = (productId: string, weekKey: string) => `${productId}\u0000${weekKey}`;

function sumByProductWeek(rows: WeeklyQuantity[]): Map<string, number> {
    const totals = new Map<string, number>();
    for (const row of rows) {
        const key = pairKey(row.productId, row.weekKey);
        totals.set(key, (totals.get(key) ?? 0) + row.quantity);
    }
    return totals;
}

// Every StockLevel row as of `today`.
export function buildStockLevels(inputs: StockLevelInputs, today: Date): StockLevelPoint[] {
    const { history, future } = stockLevelWeeks(today);
    const historyKeys = history.map(formatDay);
    const currentIndex = history.length - 1;
    const firstFuture = future[0];
    const lastFuture = future[future.length - 1];

    const sales = sumByProductWeek(inputs.sales);
    const receipts = sumByProductWeek(inputs.receipts);
    const recorded = new Map(inputs.recorded.map((r) => [pairKey(r.productId, r.weekKey), r.units]));

    // Units expected per product per future week. An order that is overdue, or
    // due later this week, hasn't arrived — today's stock doesn't hold it — so
    // it lands in the first projected week rather than in the past. One due
    // beyond the window isn't shown.
    const arrivals = new Map<string, number>();
    for (const receipt of inputs.expected) {
        if (receipt.quantity <= 0) continue;
        let week = weekStartOf(expectedArrival(receipt, today));
        if (week.getTime() < firstFuture.getTime()) week = firstFuture;
        if (week.getTime() > lastFuture.getTime()) continue;
        const key = pairKey(receipt.productId, formatDay(week));
        arrivals.set(key, (arrivals.get(key) ?? 0) + receipt.quantity);
    }

    const points: StockLevelPoint[] = [];

    for (const product of inputs.products) {
        const point = (kind: StockLevelKind, weekStart: Date, level: number, isEstimated: boolean) => {
            const units = Math.round(level);
            points.push({
                productId: product.productId,
                kind,
                weekStart,
                weekKey: formatDay(weekStart),
                units,
                value: stockValue(units, product.unitCost),
                isEstimated,
            });
        };

        if (!product.isActive) {
            // Keep the readings it has; add nothing.
            history.forEach((week, i) => {
                const units = recorded.get(pairKey(product.productId, historyKeys[i]));
                if (units !== undefined) point(StockLevelKind.Actual, week, units, false);
            });
            continue;
        }

        // Actual: today's reading for the week in progress, then back a week
        // at a time. A week with a stored reading keeps it. One without is the
        // week after it, with that later week's sales added back and its
        // receipts taken off.
        let level = product.stockAvailable;
        point(StockLevelKind.Actual, history[currentIndex], level, false);
        for (let i = currentIndex - 1; i >= 0; i--) {
            const reading = recorded.get(pairKey(product.productId, historyKeys[i]));
            if (reading !== undefined) {
                level = reading;
            } else {
                const after = pairKey(product.productId, historyKeys[i + 1]);
                level = level + (sales.get(after) ?? 0) - (receipts.get(after) ?? 0);
            }
            point(StockLevelKind.Actual, history[i], level, reading === undefined);
        }

        // Projected: starts on today's stock, so its line meets the actual
        // one. Each week sells the estimate, but only stock that is there —
        // sales can't take the level below zero, or push it further below if
        // it already is — and then takes in what is due that week.
        const weeklySale = Math.max(product.estimatedMonthlySale ?? 0, 0) / WEEKS_PER_MONTH;
        level = product.stockAvailable;
        point(StockLevelKind.Projected, history[currentIndex], level, false);
        for (const week of future) {
            if (level > 0) level = Math.max(0, level - weeklySale);
            level += arrivals.get(pairKey(product.productId, formatDay(week))) ?? 0;
            point(StockLevelKind.Projected, week, level, false);
        }
    }

    return points;
}

// ─── Reading and writing ────────────────────────────────────────────────────
// Raw SQL through Kysely, per the project's convention for anything the models
// API can't group. Result keys are camelCase (Keel runs the CamelCasePlugin
// even over raw SQL), and calendar dates are read back as 'YYYY-MM-DD' text:
// node-postgres parses a `date` column at LOCAL midnight, which would move a
// row into the previous week on a host west of Greenwich.

const utcDay = (day: string) => new Date(`${day}T00:00:00.000Z`);

// Everything buildStockLevels needs, as of `today`. Takes the executor so the
// rebuild can read inside its locked transaction.
export async function loadStockLevelInputs(today: Date, db: Database = useDatabase()): Promise<StockLevelInputs> {
    const { history } = stockLevelWeeks(today);
    const from = formatDay(history[0]);
    // Up to the end of the week in progress. Sales and bills dated after that
    // haven't moved today's stock.
    const toExclusive = formatDay(addWeeks(history[history.length - 1], 1));

    // Products that have a stock reading. Composite items and anything Zoho
    // holds no stock for have none, and are left out.
    const products = await sql<{
        id: string;
        stockAvailable: number;
        estimatedMonthlySale: string | number | null;
        weightedLandedCost: string | number | null;
        isActive: boolean;
    }>`
        select id, stock_available, estimated_monthly_sale, weighted_landed_cost, is_active
        from product
        where stock_available is not null
    `.execute(db);

    // No filter on invoiceStatus, matching the sales estimate the projection
    // is built on.
    const sales = await sql<{ productId: string; weekKey: string; quantity: string | number }>`
        select
            product_id,
            to_char(date_trunc('week', date), 'YYYY-MM-DD') as week_key,
            sum(quantity) as quantity
        from sale
        where date >= ${from}::date and date < ${toExclusive}::date
        group by product_id, to_char(date_trunc('week', date), 'YYYY-MM-DD')
    `.execute(db);

    // Stock lines only: a line with no product isn't stock we hold, and a
    // landed-cost line is a charge, not units.
    const receipts = await sql<{ productId: string; weekKey: string; quantity: string | number }>`
        select
            l.product_id,
            to_char(date_trunc('week', b.date), 'YYYY-MM-DD') as week_key,
            sum(l.quantity) as quantity
        from supplier_bill_line l
        join supplier_bill b on b.id = l.supplier_bill_id
        where l.product_id is not null
            and not l.is_landed_cost
            and b.date >= ${from}::date and b.date < ${toExclusive}::date
        group by l.product_id, to_char(date_trunc('week', b.date), 'YYYY-MM-DD')
    `.execute(db);

    const expected = await sql<{
        productId: string;
        quantity: number;
        expectedDeliveryDate: string | null;
        orderDate: string | null;
        leadTimeInDays: number | null;
    }>`
        select
            l.product_id,
            l.quantity_on_way as quantity,
            to_char(o.expected_delivery_date, 'YYYY-MM-DD') as expected_delivery_date,
            to_char(o.date, 'YYYY-MM-DD') as order_date,
            s.lead_time_in_days
        from purchase_order_line l
        join purchase_order o on o.id = l.purchase_order_id
        left join supplier s on s.id = o.supplier_id
        where l.product_id is not null and l.quantity_on_way > 0
    `.execute(db);

    const recorded = await sql<{ productId: string; weekKey: string; units: number }>`
        select product_id, week_key, units
        from stock_level
        where kind = ${StockLevelKind.Actual} and not is_estimated and week_key >= ${from}
    `.execute(db);

    const nullableNumber = (value: string | number | null) => (value === null ? null : Number(value));

    return {
        products: products.rows.map((row) => ({
            productId: row.id,
            stockAvailable: Number(row.stockAvailable),
            estimatedMonthlySale: nullableNumber(row.estimatedMonthlySale),
            unitCost: nullableNumber(row.weightedLandedCost),
            isActive: row.isActive,
        })),
        sales: sales.rows.map((row) => ({ ...row, quantity: Number(row.quantity) })),
        receipts: receipts.rows.map((row) => ({ ...row, quantity: Number(row.quantity) })),
        expected: expected.rows.map((row) => ({
            productId: row.productId,
            quantity: Number(row.quantity),
            expectedDeliveryDate: row.expectedDeliveryDate ? utcDay(row.expectedDeliveryDate) : null,
            orderDate: row.orderDate ? utcDay(row.orderDate) : null,
            leadTimeInDays: row.leadTimeInDays,
        })),
        recorded: recorded.rows.map((row) => ({ ...row, units: Number(row.units) })),
    };
}

export interface StockLevelRebuild {
    products: number;
    readings: number;
    estimated: number;
    projected: number;
}

// Rebuild the whole table as of `today` and report what it now holds.
//
// Read, delete and insert in one transaction, so a chart never sees the table
// half-written, and so the stored readings are read and written back under
// the same lock: they exist nowhere else, and a rebuild that lost them would
// turn real history into estimates. Rebuilds are serialised on an advisory
// lock for the same reason; the nightly sync and a manual run can overlap.
//
// Replaced wholesale rather than upserted because everything but the stored
// readings is re-derived each run — estimates, projections, and every row's
// value at today's cost — and a wholesale replace is also what drops the week
// that has just left the window.
export async function rebuildStockLevels(today: Date, now: Date): Promise<StockLevelRebuild> {
    const db = useDatabase();
    return await db.transaction().execute(async (trx) => {
        // Released automatically at commit or rollback.
        await sql`select pg_advisory_xact_lock(hashtext('stock_level'))`.execute(trx);

        const inputs = await loadStockLevelInputs(today, trx);
        const points = buildStockLevels(inputs, today);

        await trx.deleteFrom('stock_level').execute();

        for (let i = 0; i < points.length; i += INSERT_CHUNK) {
            const chunk = points.slice(i, i + INSERT_CHUNK).map((point) => ({
                ...point,
                // Bound as 'YYYY-MM-DD' text, not a JS Date: node-postgres
                // renders a Date in the host's local timezone, which would
                // file the row under the previous day west of Greenwich. The
                // column is typed as Date, hence the cast.
                weekStart: point.weekKey as unknown as Date,
                rebuiltAt: now,
            }));
            await trx.insertInto('stock_level').values(chunk).execute();
        }

        const actual = points.filter((p) => p.kind === StockLevelKind.Actual);
        const estimated = actual.filter((p) => p.isEstimated).length;
        return {
            products: inputs.products.filter((p) => p.isActive).length,
            readings: actual.length - estimated,
            estimated,
            projected: points.length - actual.length,
        };
    });
}

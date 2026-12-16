import { actions, flows, models, resetDatabase } from '@teamkeel/testing';
import { StockLevelKind, Team, useDatabase } from '@teamkeel/sdk';
import { sql } from 'kysely';
import { beforeEach, describe, expect, test } from 'vitest';
import {
    DEFAULT_LEAD_TIME_DAYS,
    STOCK_LEVEL_WEEKS_BACK,
    STOCK_LEVEL_WEEKS_FORWARD,
    addDays,
    buildStockLevels,
    expectedArrival,
    rebuildStockLevels,
    stockLevelWeeks,
    stockValue,
    weekStartOf,
    type ExpectedReceipt,
    type StockLevelInputs,
    type StockLevelProduct,
} from './stockLevelHelpers';

const utc = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

// "today" for the tests: a Wednesday, so the week in progress began on Monday
// 7 December and the first projected week begins on the 14th.
const TODAY = utc('2026-12-09');
const THIS_WEEK = '2026-12-07';

const product = (overrides: Partial<StockLevelProduct> = {}): StockLevelProduct => ({
    productId: 'p1',
    stockAvailable: 50,
    estimatedMonthlySale: null,
    unitCost: null,
    isActive: true,
    ...overrides,
});

const inputs = (overrides: Partial<StockLevelInputs> = {}): StockLevelInputs => ({
    products: [product()],
    sales: [],
    receipts: [],
    expected: [],
    recorded: [],
    ...overrides,
});

const onOrder = (overrides: Partial<ExpectedReceipt> = {}): ExpectedReceipt => ({
    productId: 'p1',
    quantity: 100,
    expectedDeliveryDate: null,
    orderDate: null,
    leadTimeInDays: null,
    ...overrides,
});

// The built rows of one kind for one product, as { weekKey: units }.
const levels = (input: StockLevelInputs, kind: StockLevelKind, productId = 'p1') =>
    Object.fromEntries(
        buildStockLevels(input, TODAY)
            .filter((p) => p.kind === kind && p.productId === productId)
            .map((p) => [p.weekKey, p.units]),
    );

describe('calendar helpers', () => {
    test('weekStartOf is the Monday of the week, read in UTC', () => {
        expect(weekStartOf(utc('2026-12-07')).toISOString()).toBe('2026-12-07T00:00:00.000Z'); // a Monday
        expect(weekStartOf(utc('2026-12-09')).toISOString()).toBe('2026-12-07T00:00:00.000Z');
        // Sunday closes the week that began six days before.
        expect(weekStartOf(utc('2026-12-13')).toISOString()).toBe('2026-12-07T00:00:00.000Z');
        // 23:00 UTC on Sunday is already Monday east of Greenwich.
        expect(weekStartOf(new Date('2026-12-13T23:00:00.000Z')).toISOString()).toBe('2026-12-07T00:00:00.000Z');
        // Across a year end.
        expect(weekStartOf(utc('2027-01-01')).toISOString()).toBe('2026-12-28T00:00:00.000Z');
    });

    test('the window is a year of history ending this week, then half a year ahead', () => {
        const { history, future } = stockLevelWeeks(TODAY);

        expect(history).toHaveLength(STOCK_LEVEL_WEEKS_BACK + 1);
        expect(history[history.length - 1].toISOString().slice(0, 10)).toBe(THIS_WEEK);
        expect(history[0].toISOString().slice(0, 10)).toBe('2025-12-08');

        expect(future).toHaveLength(STOCK_LEVEL_WEEKS_FORWARD);
        expect(future[0].toISOString().slice(0, 10)).toBe('2026-12-14');
        expect(future[future.length - 1].toISOString().slice(0, 10)).toBe('2027-06-07');
    });
});

describe('stockValue', () => {
    test('is units at cost, to the cent', () => {
        expect(stockValue(3, 0.335)).toBe(1.01);
    });

    test('is nothing for negative stock or a product with no cost', () => {
        expect(stockValue(-5, 10)).toBe(0);
        expect(stockValue(0, 10)).toBe(0);
        expect(stockValue(5, null)).toBe(0);
        expect(stockValue(5, 0)).toBe(0);
    });
});

describe('expectedArrival', () => {
    test("uses the order's expected delivery date when it has one", () => {
        const receipt = onOrder({ expectedDeliveryDate: utc('2027-01-20'), orderDate: utc('2026-11-01'), leadTimeInDays: 30 });
        expect(expectedArrival(receipt, TODAY)).toEqual(utc('2027-01-20'));
    });

    test("falls back to the order date plus the supplier's lead time", () => {
        const receipt = onOrder({ orderDate: utc('2026-12-01'), leadTimeInDays: 30 });
        expect(expectedArrival(receipt, TODAY)).toEqual(utc('2026-12-31'));
    });

    test('assumes the default lead time, from today if the order has no date', () => {
        expect(expectedArrival(onOrder({ orderDate: utc('2026-12-01') }), TODAY)).toEqual(
            addDays(utc('2026-12-01'), DEFAULT_LEAD_TIME_DAYS),
        );
        expect(expectedArrival(onOrder(), TODAY)).toEqual(addDays(TODAY, DEFAULT_LEAD_TIME_DAYS));
    });
});

describe('buildStockLevels: actual', () => {
    test("holds today's stock for the week in progress, as a reading", () => {
        const points = buildStockLevels(inputs(), TODAY);
        const current = points.find((p) => p.kind === StockLevelKind.Actual && p.weekKey === THIS_WEEK)!;

        expect(current).toMatchObject({ units: 50, isEstimated: false });
        expect(current.weekStart.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    });

    test('walks back from today, adding sales back and taking receipts off', () => {
        const actual = levels(
            inputs({
                sales: [
                    { productId: 'p1', weekKey: THIS_WEEK, quantity: 5 },
                    { productId: 'p1', weekKey: '2026-11-30', quantity: 10 },
                ],
                receipts: [{ productId: 'p1', weekKey: '2026-11-30', quantity: 40 }],
            }),
            StockLevelKind.Actual,
        );

        expect(actual[THIS_WEEK]).toBe(50);
        // This week's 5 sales hadn't happened at the end of last week.
        expect(actual['2026-11-30']).toBe(55);
        // Nor had last week's 10 sales or its 40 received, the week before.
        expect(actual['2026-11-23']).toBe(25);
        // Nothing moved before that, so the level carries back unchanged.
        expect(actual['2026-11-16']).toBe(25);
        expect(actual['2025-12-08']).toBe(25);
    });

    test('marks every week but the one in progress as estimated', () => {
        const actual = buildStockLevels(inputs(), TODAY).filter((p) => p.kind === StockLevelKind.Actual);

        expect(actual.filter((p) => !p.isEstimated).map((p) => p.weekKey)).toEqual([THIS_WEEK]);
        expect(actual.filter((p) => p.isEstimated)).toHaveLength(STOCK_LEVEL_WEEKS_BACK);
    });

    test('keeps a stored reading, and estimates earlier weeks from it', () => {
        const input = inputs({
            // Walking back from today's 50 would put this week at 55.
            sales: [
                { productId: 'p1', weekKey: THIS_WEEK, quantity: 5 },
                { productId: 'p1', weekKey: '2026-11-30', quantity: 10 },
            ],
            recorded: [{ productId: 'p1', weekKey: '2026-11-30', units: 70 }],
        });
        const points = buildStockLevels(input, TODAY).filter((p) => p.kind === StockLevelKind.Actual);
        const at = (weekKey: string) => points.find((p) => p.weekKey === weekKey)!;

        expect(at('2026-11-30')).toMatchObject({ units: 70, isEstimated: false });
        // From the reading, not from today: 70 + that week's 10 sales.
        expect(at('2026-11-23')).toMatchObject({ units: 80, isEstimated: true });
    });

    test("a stored reading for the week in progress gives way to today's stock", () => {
        const actual = levels(inputs({ recorded: [{ productId: 'p1', weekKey: THIS_WEEK, units: 99 }] }), StockLevelKind.Actual);
        expect(actual[THIS_WEEK]).toBe(50);
    });

    test('rounds fractional bill quantities to whole units', () => {
        const actual = levels(
            inputs({ receipts: [{ productId: 'p1', weekKey: THIS_WEEK, quantity: 10.4 }] }),
            StockLevelKind.Actual,
        );
        expect(actual['2026-11-30']).toBe(40); // 50 − 10.4 = 39.6
    });
});

describe('buildStockLevels: projected', () => {
    test("starts on today's stock, in the week in progress", () => {
        const projected = levels(inputs({ products: [product({ estimatedMonthlySale: 13 })] }), StockLevelKind.Projected);
        expect(projected[THIS_WEEK]).toBe(50);
    });

    test('sells the monthly estimate week by week and stops at zero', () => {
        // 13 a month is 3 a week.
        const projected = levels(
            inputs({ products: [product({ stockAvailable: 20, estimatedMonthlySale: 13 })] }),
            StockLevelKind.Projected,
        );

        expect(projected['2026-12-14']).toBe(17);
        expect(projected['2026-12-21']).toBe(14);
        expect(projected['2027-01-18']).toBe(2);
        // 2 left and 3 to sell: it runs out, and stays out.
        expect(projected['2027-01-25']).toBe(0);
        expect(projected['2027-06-07']).toBe(0);
    });

    test('holds level with no estimate', () => {
        const projected = levels(inputs(), StockLevelKind.Projected);
        expect(new Set(Object.values(projected))).toEqual(new Set([50]));
    });

    test('adds purchase order units in the week they are expected', () => {
        const projected = levels(
            inputs({
                products: [product({ stockAvailable: 20, estimatedMonthlySale: 13 })],
                expected: [onOrder({ expectedDeliveryDate: utc('2027-01-20') })], // a Wednesday
            }),
            StockLevelKind.Projected,
        );

        expect(projected['2027-01-11']).toBe(5);
        expect(projected['2027-01-18']).toBe(102); // 5 − 3 sold + 100 in
        expect(projected['2027-01-25']).toBe(99);
    });

    test('adds up several orders landing in one week', () => {
        const projected = levels(
            inputs({
                expected: [
                    onOrder({ quantity: 30, expectedDeliveryDate: utc('2026-12-21') }),
                    onOrder({ quantity: 20, expectedDeliveryDate: utc('2026-12-24') }),
                ],
            }),
            StockLevelKind.Projected,
        );
        expect(projected['2026-12-21']).toBe(100);
    });

    test('lands an overdue order, or one due later this week, in the first projected week', () => {
        for (const expectedDeliveryDate of [utc('2026-10-01'), utc('2026-12-11')]) {
            const projected = levels(inputs({ expected: [onOrder({ expectedDeliveryDate })] }), StockLevelKind.Projected);

            expect(projected[THIS_WEEK]).toBe(50);
            expect(projected['2026-12-14']).toBe(150);
        }
    });

    test('leaves out an order due beyond the window', () => {
        const projected = levels(
            inputs({ expected: [onOrder({ expectedDeliveryDate: utc('2027-06-14') })] }),
            StockLevelKind.Projected,
        );
        expect(projected['2027-06-07']).toBe(50);
    });

    test('ignores a line with nothing still to arrive', () => {
        const projected = levels(
            inputs({ expected: [onOrder({ quantity: 0, expectedDeliveryDate: utc('2026-12-21') })] }),
            StockLevelKind.Projected,
        );
        expect(projected['2026-12-21']).toBe(50);
    });

    test('leaves negative stock where it is until an order arrives', () => {
        const projected = levels(
            inputs({
                products: [product({ stockAvailable: -3, estimatedMonthlySale: 13 })],
                expected: [onOrder({ quantity: 10, expectedDeliveryDate: utc('2026-12-28') })],
            }),
            StockLevelKind.Projected,
        );

        // Sales don't push it further below zero…
        expect(projected['2026-12-21']).toBe(-3);
        // …and the order fills the backlog first.
        expect(projected['2026-12-28']).toBe(7);
        expect(projected['2027-01-04']).toBe(4);
    });
});

describe('buildStockLevels: rows', () => {
    test('values every row at the current cost, and negative stock at nothing', () => {
        const points = buildStockLevels(
            inputs({
                products: [product({ stockAvailable: 20, estimatedMonthlySale: 13, unitCost: 2.5 })],
                sales: [{ productId: 'p1', weekKey: THIS_WEEK, quantity: 4 }],
                // Takes the walk-back below zero the week before last.
                receipts: [{ productId: 'p1', weekKey: '2026-11-30', quantity: 30 }],
            }),
            TODAY,
        );
        const at = (kind: StockLevelKind, weekKey: string) => points.find((p) => p.kind === kind && p.weekKey === weekKey)!;

        expect(at(StockLevelKind.Actual, THIS_WEEK).value).toBe(50);
        expect(at(StockLevelKind.Actual, '2026-11-30').value).toBe(60); // 24 units
        expect(at(StockLevelKind.Actual, '2026-11-23')).toMatchObject({ units: -6, value: 0 });
        expect(at(StockLevelKind.Projected, '2026-12-14').value).toBe(42.5); // 17 units
    });

    test('is dense: every active product has every week of the window', () => {
        const points = buildStockLevels(
            inputs({ products: [product(), product({ productId: 'p2', stockAvailable: 0 })] }),
            TODAY,
        );

        for (const productId of ['p1', 'p2']) {
            const own = points.filter((p) => p.productId === productId);
            expect(own.filter((p) => p.kind === StockLevelKind.Actual)).toHaveLength(STOCK_LEVEL_WEEKS_BACK + 1);
            // The week in progress, then the weeks ahead.
            expect(own.filter((p) => p.kind === StockLevelKind.Projected)).toHaveLength(STOCK_LEVEL_WEEKS_FORWARD + 1);
            expect(new Set(own.map((p) => `${p.kind}:${p.weekKey}`)).size).toBe(own.length);
        }
    });

    test('keeps the movements of one product out of another', () => {
        const input = inputs({
            products: [product(), product({ productId: 'p2', stockAvailable: 8 })],
            sales: [{ productId: 'p2', weekKey: THIS_WEEK, quantity: 2 }],
            expected: [onOrder({ productId: 'p2', quantity: 5, expectedDeliveryDate: utc('2026-12-21') })],
        });

        expect(levels(input, StockLevelKind.Actual, 'p1')['2026-11-30']).toBe(50);
        expect(levels(input, StockLevelKind.Actual, 'p2')['2026-11-30']).toBe(10);
        expect(levels(input, StockLevelKind.Projected, 'p1')['2026-12-21']).toBe(50);
        expect(levels(input, StockLevelKind.Projected, 'p2')['2026-12-21']).toBe(13);
    });

    test('an inactive product keeps its readings and gets nothing new', () => {
        const points = buildStockLevels(
            inputs({
                products: [product({ isActive: false, unitCost: 2 })],
                recorded: [
                    { productId: 'p1', weekKey: '2026-11-23', units: 12 },
                    { productId: 'p1', weekKey: '2026-11-30', units: 9 },
                ],
            }),
            TODAY,
        );

        expect(points.map((p) => [p.kind, p.weekKey, p.units, p.value, p.isEstimated])).toEqual([
            [StockLevelKind.Actual, '2026-11-23', 12, 24, false],
            [StockLevelKind.Actual, '2026-11-30', 9, 18, false],
        ]);
    });
});

describe('rebuildStockLevels', () => {
    beforeEach(resetDatabase);

    // The stored rows, with the week read as text so the assertions see what
    // Postgres holds rather than what the driver parses it back into.
    const stored = async (kind: StockLevelKind, productId: string) => {
        const result = await sql<{ week: string; weekKey: string; units: number; value: string; isEstimated: boolean }>`
            select to_char(week_start, 'YYYY-MM-DD') as week, week_key, units, value, is_estimated
            from stock_level
            where kind = ${kind} and product_id = ${productId}
            order by week_start asc
        `.execute(useDatabase());
        return new Map(result.rows.map((row) => [row.week, { ...row, value: Number(row.value) }]));
    };

    // Widget: 50 in stock, selling 13 a month (3 a week), landed at 5 a unit.
    //   bill   Tue 10 Nov   40 received
    //   sale   Tue  1 Dec   10 sold
    //   sale   Tue  8 Dec    5 sold (the week in progress)
    //   order  due Wed 20 Jan, 100 on the way
    const seed = async () => {
        const brand = await models.brand.create({ name: 'Acme' });
        const channel = await models.channel.create({ name: 'Shop' });
        const supplier = await models.supplier.create({ name: 'Maker', leadTimeInDays: 30 });
        const widget = await models.product.create({
            name: 'Widget',
            sku: 'WID-1',
            brandId: brand.id,
            stockAvailable: 50,
            estimatedMonthlySale: 13,
        });

        const bill = await models.supplierBill.create({ zohoBillId: 'zb-1', billNumber: 'B-1', date: utc('2026-11-10'), zohoModifiedAt: TODAY });
        await models.supplierBillLine.create({ supplierBillId: bill.id, productId: widget.id, unitCost: 5, quantity: 40, zohoLineItemId: 'li-1', position: 1 });
        // A charge on the same bill, at the same unit cost so the weighted
        // cost stays 5: a cost, not units received.
        await models.supplierBillLine.create({ supplierBillId: bill.id, productId: widget.id, unitCost: 5, quantity: 1, isLandedCost: true, zohoLineItemId: 'li-2', position: 2 });

        const sale = (ref: string, date: string, quantity: number, productId = widget.id) =>
            models.sale.create({ invoiceNumber: `INV-${ref}`, lineItemId: ref, lineKey: ref, channelId: channel.id, productId, date: utc(date), quantity, price: 10 });
        await sale('a', '2026-12-01', 10);
        await sale('b', '2026-12-08', 5);

        const order = await models.purchaseOrder.create({
            purchaseOrderNumber: 'PO-1',
            zohoPurchaseOrderId: 'zpo-1',
            supplierId: supplier.id,
            date: utc('2026-11-20'),
            expectedDeliveryDate: utc('2027-01-20'),
            isPlaced: true,
            zohoModifiedAt: TODAY,
        });
        await models.purchaseOrderLine.create({ purchaseOrderId: order.id, productId: widget.id, quantityOrdered: 100, quantityOnWay: 100, zohoLineItemId: 'pol-1', position: 1 });
        // Fully received: nothing more to come from this line.
        await models.purchaseOrderLine.create({ purchaseOrderId: order.id, productId: widget.id, quantityOrdered: 60, quantityReceived: 60, quantityOnWay: 0, zohoLineItemId: 'pol-2', position: 2 });

        return { brand, channel, supplier, widget, sale, order };
    };

    test('writes the actual series from stock, sales and bills', async () => {
        const { widget } = await seed();

        const result = await rebuildStockLevels(TODAY, TODAY);
        const actual = await stored(StockLevelKind.Actual, widget.id);

        expect(result).toEqual({
            products: 1,
            readings: 1,
            estimated: STOCK_LEVEL_WEEKS_BACK,
            projected: STOCK_LEVEL_WEEKS_FORWARD + 1,
        });
        expect(actual.size).toBe(STOCK_LEVEL_WEEKS_BACK + 1);

        expect(actual.get(THIS_WEEK)).toMatchObject({ weekKey: THIS_WEEK, units: 50, value: 250, isEstimated: false });
        expect(actual.get('2026-11-30')).toMatchObject({ units: 55, value: 275, isEstimated: true });
        expect(actual.get('2026-11-23')!.units).toBe(65);
        expect(actual.get('2026-11-09')!.units).toBe(65);
        // Before the bill's 40 arrived. The freight line added nothing.
        expect(actual.get('2026-11-02')!.units).toBe(25);
        expect(actual.get('2025-12-08')!.units).toBe(25);
    });

    test('writes the projection from the estimate and the orders on the way', async () => {
        const { widget } = await seed();

        await rebuildStockLevels(TODAY, TODAY);
        const projected = await stored(StockLevelKind.Projected, widget.id);

        expect(projected.size).toBe(STOCK_LEVEL_WEEKS_FORWARD + 1);
        expect(projected.get(THIS_WEEK)).toMatchObject({ units: 50, value: 250, isEstimated: false });
        expect(projected.get('2026-12-14')!.units).toBe(47);
        expect(projected.get('2027-01-11')!.units).toBe(35);
        // 100 land; the received line adds nothing.
        expect(projected.get('2027-01-18')!.units).toBe(132);
        expect(projected.get('2027-01-18')!.value).toBe(660);
    });

    test("dates an order with no expected date from its order date and its supplier's lead time", async () => {
        const { widget, order } = await seed();
        await models.purchaseOrder.update({ id: order.id }, { expectedDeliveryDate: null });

        await rebuildStockLevels(TODAY, TODAY);
        const projected = await stored(StockLevelKind.Projected, widget.id);

        // Ordered 20 Nov + 30 days = Sun 20 Dec, in the week of the 14th.
        expect(projected.get('2026-12-14')!.units).toBe(147);
    });

    test('leaves out sales and bills dated after the week in progress', async () => {
        const { widget, sale } = await seed();
        await sale('future', '2026-12-15', 7);

        await rebuildStockLevels(TODAY, TODAY);

        expect((await stored(StockLevelKind.Actual, widget.id)).get('2026-11-30')!.units).toBe(55);
    });

    test('leaves out products with no stock reading', async () => {
        const { brand, widget, sale } = await seed();
        const unread = await models.product.create({ name: 'Bundle', sku: 'BUN-1', brandId: brand.id });
        await sale('c', '2026-12-08', 1, unread.id);

        await rebuildStockLevels(TODAY, TODAY);

        expect(await models.stockLevel.findMany({ where: { productId: unread.id } })).toHaveLength(0);
        expect((await stored(StockLevelKind.Actual, widget.id)).size).toBe(STOCK_LEVEL_WEEKS_BACK + 1);
    });

    test('a re-run on the same day changes nothing', async () => {
        const { widget } = await seed();

        await rebuildStockLevels(TODAY, TODAY);
        const first = await stored(StockLevelKind.Actual, widget.id);
        await rebuildStockLevels(TODAY, TODAY);

        expect(await stored(StockLevelKind.Actual, widget.id)).toEqual(first);
        expect(await models.stockLevel.findMany()).toHaveLength(STOCK_LEVEL_WEEKS_BACK + 1 + STOCK_LEVEL_WEEKS_FORWARD + 1);
    });

    test('a later run in the same week moves that week to the new reading', async () => {
        const { widget } = await seed();
        await rebuildStockLevels(TODAY, TODAY);

        await models.product.update({ id: widget.id }, { stockAvailable: 46 });
        const friday = utc('2026-12-11');
        await rebuildStockLevels(friday, friday);

        const actual = await stored(StockLevelKind.Actual, widget.id);
        expect(actual.get(THIS_WEEK)).toMatchObject({ units: 46, isEstimated: false });
        // Last week is still an estimate, now walked back from 46.
        expect(actual.get('2026-11-30')).toMatchObject({ units: 51, isEstimated: true });
    });

    test('the next week keeps the last reading, whatever sales and bills say', async () => {
        const { widget, sale } = await seed();
        await rebuildStockLevels(TODAY, TODAY);

        // A stock take wrote 9 off, which no sale or bill shows.
        await models.product.update({ id: widget.id }, { stockAvailable: 38 });
        await sale('d', '2026-12-15', 3);
        const nextWeek = utc('2026-12-16');
        const result = await rebuildStockLevels(nextWeek, nextWeek);

        const actual = await stored(StockLevelKind.Actual, widget.id);
        expect(result.readings).toBe(2);
        expect(actual.get('2026-12-14')).toMatchObject({ units: 38, isEstimated: false });
        // Walking back from 38 would give 41. The reading taken that week stands.
        expect(actual.get(THIS_WEEK)).toMatchObject({ units: 50, isEstimated: false });
        // Weeks before the first reading are estimated from it, as they were.
        expect(actual.get('2026-11-30')).toMatchObject({ units: 55, isEstimated: true });

        // The window has moved on a week at both ends.
        expect(actual.has('2025-12-08')).toBe(false);
        expect(actual.has('2025-12-15')).toBe(true);
        const projected = await stored(StockLevelKind.Projected, widget.id);
        expect(projected.has(THIS_WEEK)).toBe(false);
        expect(projected.get('2026-12-14')!.units).toBe(38);
        expect(projected.has('2027-06-14')).toBe(true);
    });

    test('revalues every row when the landed cost changes', async () => {
        const { widget } = await seed();
        await rebuildStockLevels(TODAY, TODAY);

        // A second bill a year earlier, outside the window: 41 more at 15
        // against the 41 billed at 5, so the weighted cost becomes 10 and the
        // walk-back is untouched.
        const bill = await models.supplierBill.create({ zohoBillId: 'zb-2', billNumber: 'B-2', date: utc('2025-06-01'), zohoModifiedAt: TODAY });
        await models.supplierBillLine.create({ supplierBillId: bill.id, productId: widget.id, unitCost: 15, quantity: 41, zohoLineItemId: 'li-3', position: 1 });
        await rebuildStockLevels(TODAY, TODAY);

        const actual = await stored(StockLevelKind.Actual, widget.id);
        expect(actual.get(THIS_WEEK)).toMatchObject({ units: 50, value: 500 });
        expect(actual.get('2026-11-30')).toMatchObject({ units: 55, value: 550 });
    });

    test('a deactivated product keeps its readings and stops there', async () => {
        const { widget } = await seed();
        await rebuildStockLevels(TODAY, TODAY);

        await models.product.update({ id: widget.id }, { isActive: false });
        const nextWeek = utc('2026-12-16');
        const result = await rebuildStockLevels(nextWeek, nextWeek);

        expect(result).toEqual({ products: 0, readings: 1, estimated: 0, projected: 0 });
        const actual = await stored(StockLevelKind.Actual, widget.id);
        expect([...actual.keys()]).toEqual([THIS_WEEK]);
        expect(actual.get(THIS_WEEK)).toMatchObject({ units: 50, isEstimated: false });
    });
});

describe('stock level actions and flow', () => {
    beforeEach(resetDatabase);

    async function operator() {
        const email = 'ops@tradeworks.test';
        const user = await models.user.create({ email, teams: [Team.Warehouse] });
        return await models.identity.create({ email, userId: user.id });
    }

    test('listStockLevels filters by product and kind, oldest week first', async () => {
        const brand = await models.brand.create({ name: 'Acme' });
        const widget = await models.product.create({ name: 'Widget', sku: 'WID-1', brandId: brand.id, stockAvailable: 5 });
        await models.product.create({ name: 'Gadget', sku: 'GAD-1', brandId: brand.id, stockAvailable: 7 });
        await rebuildStockLevels(TODAY, TODAY);

        const res = await actions.withIdentity(await operator()).listStockLevels({
            where: { product: { id: { equals: widget.id } }, kind: { equals: StockLevelKind.Projected } },
            first: 100,
        });

        expect(res.results).toHaveLength(STOCK_LEVEL_WEEKS_FORWARD + 1);
        expect(res.results.every((r) => r.productId === widget.id && r.units === 5)).toBe(true);
        // The test client revives any date-shaped string as a Date, this
        // Text key included, so read it back either way.
        expect(new Date(res.results[0].weekKey).toISOString().slice(0, 10)).toBe(THIS_WEEK);
    });

    test('RebuildStockLevels fills the table', async () => {
        const brand = await models.brand.create({ name: 'Acme' });
        await models.product.create({ name: 'Widget', sku: 'WID-1', brandId: brand.id, stockAvailable: 5 });

        const authed = flows.rebuildStockLevels.withIdentity(await operator());
        const run = await authed.start({});
        const finished = await authed.untilFinished(run.id, 30_000);

        expect(finished.status).toBe('COMPLETED');
        expect(await models.stockLevel.findMany()).toHaveLength(STOCK_LEVEL_WEEKS_BACK + 1 + STOCK_LEVEL_WEEKS_FORWARD + 1);
    });
});

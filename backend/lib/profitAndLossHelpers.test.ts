import { models, resetDatabase } from '@teamkeel/testing';
import { beforeEach, describe, expect, test } from 'vitest';
import {
    PROFIT_AND_LOSS_FIRST_MONTH,
    ProfitAndLossStep,
    chunkByYear,
    parseAmount,
    parseProfitAndLoss,
    reportMonths,
    syncProfitAndLoss,
    syncProfitAndLossByYear,
} from './profitAndLossHelpers';
import { ZohoApiError, ZohoGet } from './zohoInventoryApi';

const utc = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

// A Profit and Loss report shaped as Zoho Books returns it: sections nested
// under account_transactions, accounts at the leaves.
const report = (o: { income?: any; cogs?: any; gross?: any; opex?: any; operating?: any; net?: any } = {}) => ({
    code: 0,
    profit_and_loss: [
        {
            name: 'Gross Profit',
            total: o.gross ?? 40000,
            account_transactions: [
                {
                    name: 'Operating Income',
                    total: o.income ?? 100000,
                    account_transactions: [{ account_id: '1', name: 'Sales', total: o.income ?? 100000 }],
                },
                {
                    name: 'Cost of Goods Sold',
                    total: o.cogs ?? 60000,
                    account_transactions: [{ account_id: '2', name: 'Cost of Goods Sold', total: o.cogs ?? 60000 }],
                },
            ],
        },
        {
            name: 'Operating Profit',
            total: o.operating ?? 15000,
            account_transactions: [
                {
                    name: 'Operating Expense',
                    total: o.opex ?? 25000,
                    account_transactions: [
                        { account_id: '3', name: 'Salaries', total: 20000 },
                        { account_id: '4', name: 'Rent', total: 5000 },
                    ],
                },
            ],
        },
        {
            name: 'Net Profit/Loss',
            total: o.net ?? 14000,
            account_transactions: [
                { name: 'Non Operating Income', total: 500, account_transactions: [] },
                { name: 'Non Operating Expense', total: 1500, account_transactions: [] },
            ],
        },
    ],
});

describe('reportMonths', () => {
    test('runs from the first month to the month in progress, oldest first', () => {
        expect(reportMonths('2026-10', utc('2026-12-22'))).toEqual([
            { monthKey: '2026-10', fromDate: '2026-10-01', toDate: '2026-10-31' },
            { monthKey: '2026-11', fromDate: '2026-11-01', toDate: '2026-11-30' },
            { monthKey: '2026-12', fromDate: '2026-12-01', toDate: '2026-12-31' },
        ]);
    });

    test('crosses a year boundary and ends February on the right day', () => {
        const months = reportMonths('2027-12', utc('2028-03-01'));
        expect(months.map((m) => m.monthKey)).toEqual(['2027-12', '2028-01', '2028-02', '2028-03']);
        expect(months[2].toDate).toBe('2028-02-29');
    });

    test('covers all of history from the start of the books', () => {
        const months = reportMonths(PROFIT_AND_LOSS_FIRST_MONTH, utc('2026-12-22'));
        expect(months).toHaveLength(72);
        expect(months[0].monthKey).toBe('2021-01');
        expect(months[71].monthKey).toBe('2026-12');
    });

    test('reads the month in UTC', () => {
        // 23:30 on 31 Oct UTC is already 1 Nov in Johannesburg; the month is
        // still October.
        expect(reportMonths('2026-10', new Date('2026-10-31T23:30:00.000Z')).map((m) => m.monthKey)).toEqual([
            '2026-10',
        ]);
    });

    test('is empty when the first month is still to come, and rejects a malformed one', () => {
        expect(reportMonths('2027-01', utc('2026-12-22'))).toEqual([]);
        expect(() => reportMonths('2021-1', utc('2026-12-22'))).toThrow(/YYYY-MM/);
    });
});

describe('parseAmount', () => {
    test('takes numbers and Zoho-formatted strings', () => {
        expect(parseAmount(1234.5)).toBe(1234.5);
        expect(parseAmount('12,345.67')).toBe(12345.67);
        expect(parseAmount('-2,000.00')).toBe(-2000);
        expect(parseAmount('R 1,000')).toBe(1000);
    });

    test('rejects what is not an amount', () => {
        expect(parseAmount('')).toBeNull();
        expect(parseAmount(null)).toBeNull();
        expect(parseAmount(undefined)).toBeNull();
        expect(parseAmount(Number.NaN)).toBeNull();
    });
});

describe('parseProfitAndLoss', () => {
    test('reads every section by its heading, wherever it is nested', () => {
        expect(parseProfitAndLoss(report())).toEqual({
            revenue: 100000,
            costOfGoodsSold: 60000,
            grossProfit: 40000,
            operatingExpenses: 25000,
            operatingProfit: 15000,
            nonOperatingIncome: 500,
            nonOperatingExpenses: 1500,
            netProfit: 14000,
        });
    });

    test('keeps a loss negative', () => {
        expect(parseProfitAndLoss(report({ net: '-3,250.50' })).netProfit).toBe(-3250.5);
    });

    test('takes the section, not an account of the same name inside it', () => {
        // The Cost of Goods Sold section holds an account also called "Cost
        // of Goods Sold"; give it a different total to tell them apart.
        const body = report();
        body.profit_and_loss[0].account_transactions[1].total = 60000;
        (body.profit_and_loss[0].account_transactions[1].account_transactions as any[])[0].total = 1;
        expect(parseProfitAndLoss(body).costOfGoodsSold).toBe(60000);
    });

    test('counts a section missing from a quiet month as zero', () => {
        const body = report();
        body.profit_and_loss[2].account_transactions = [];
        const figures = parseProfitAndLoss(body);
        expect(figures.nonOperatingIncome).toBe(0);
        expect(figures.nonOperatingExpenses).toBe(0);
        expect(figures.netProfit).toBe(14000);
    });

    test('fails, naming the headings it found, when a required section is missing', () => {
        const body = report();
        body.profit_and_loss = body.profit_and_loss.filter((s) => s.name !== 'Net Profit/Loss');
        expect(() => parseProfitAndLoss(body)).toThrow(/netProfit.*Headings found: Gross Profit/);
    });

    test('fails on a body with no report at all', () => {
        expect(() => parseProfitAndLoss({ code: 0 })).toThrow(/revenue, grossProfit, netProfit/);
    });
});

describe('syncProfitAndLoss', () => {
    beforeEach(resetDatabase);

    const months = reportMonths('2026-10', utc('2026-12-22'));
    const NOW = new Date('2026-12-22T06:00:00.000Z');

    // Answers each month's report from `byFromDate`, recording the queries.
    const fakeGet = (byFromDate: Record<string, any>) => {
        const calls: Record<string, string>[] = [];
        const get: ZohoGet = async (path, query = {}) => {
            expect(path).toBe('/reports/profitandloss');
            calls.push(query);
            const answer = byFromDate[query.from_date];
            if (answer instanceof Error) throw answer;
            return answer;
        };
        return { get, calls };
    };

    test('stores one row per month, with its margins', async () => {
        const { get, calls } = fakeGet({
            '2026-10-01': report(),
            '2026-11-01': report({ income: 50000, gross: 20000, net: -5000 }),
            '2026-12-01': report({ income: 0, gross: 0, net: -2000 }),
        });

        const summary = await syncProfitAndLoss(get, months, NOW);

        expect(summary.stoppedAt).toBeNull();
        expect(calls).toEqual([
            { from_date: '2026-10-01', to_date: '2026-10-31' },
            { from_date: '2026-11-01', to_date: '2026-11-30' },
            { from_date: '2026-12-01', to_date: '2026-12-31' },
        ]);

        const rows = await models.monthlyProfitAndLoss.findMany({ orderBy: { month: 'asc' } });
        expect(rows.map((r) => r.monthKey)).toEqual(['2026-10', '2026-11', '2026-12']);
        expect(rows[0].month.toISOString().slice(0, 10)).toBe('2026-10-01');
        expect(rows[0].revenue).toBe(100000);
        expect(rows[0].operatingExpenses).toBe(25000);
        expect(rows[0].grossProfitMargin).toBeCloseTo(0.4);
        expect(rows[0].netProfitMargin).toBeCloseTo(0.14);
        expect(rows[1].netProfitMargin).toBeCloseTo(-0.1);
        // No revenue: zero, not a division by zero.
        expect(rows[2].grossProfitMargin).toBe(0);
        expect(rows[2].netProfitMargin).toBe(0);
    });

    test('rewrites a month already stored', async () => {
        await syncProfitAndLoss(fakeGet({ '2026-12-01': report() }).get, months.slice(2), NOW);
        await syncProfitAndLoss(fakeGet({ '2026-12-01': report({ net: 9000 }) }).get, months.slice(2), NOW);

        const rows = await models.monthlyProfitAndLoss.findMany();
        expect(rows).toHaveLength(1);
        expect(rows[0].netProfit).toBe(9000);
    });

    test("stops at Zoho's daily limit, keeping the months already read", async () => {
        const limit = new ZohoApiError('/reports/profitandloss', 429, '{"code":45,"message":"call rate limit"}');
        const { get } = fakeGet({ '2026-10-01': report(), '2026-11-01': limit, '2026-12-01': report() });

        const summary = await syncProfitAndLoss(get, months, NOW);

        expect(summary).toMatchObject({ stoppedAt: '2026-11', synced: [{ monthKey: '2026-10' }] });
        expect(await models.monthlyProfitAndLoss.findMany()).toHaveLength(1);
    });

    test('fails on any other Zoho error', async () => {
        const denied = new ZohoApiError('/reports/profitandloss', 401, '{"code":57,"message":"not authorized"}');
        await expect(syncProfitAndLoss(fakeGet({ '2026-10-01': denied }).get, months, NOW)).rejects.toThrow(/401/);
    });
});

describe('chunkByYear', () => {
    test('splits a run into calendar years of at most 12 months', () => {
        const chunks = chunkByYear(reportMonths('2021-01', utc('2023-03-15')));
        expect(chunks.map((c) => c.map((m) => m.monthKey).join(','))).toEqual([
            expect.stringMatching(/^2021-01,.*,2021-12$/),
            expect.stringMatching(/^2022-01,.*,2022-12$/),
            '2023-01,2023-02,2023-03',
        ]);
        expect(chunks.every((c) => c.length <= 12)).toBe(true);
    });
});

describe('syncProfitAndLossByYear', () => {
    beforeEach(resetDatabase);

    const NOW = new Date('2026-12-22T06:00:00.000Z');

    // Runs each step straight away, recording its name and options.
    const fakeStep = () => {
        const steps: { name: string; options: Parameters<ProfitAndLossStep>[1] }[] = [];
        const step: ProfitAndLossStep = async (name, options, fn) => {
            steps.push({ name, options });
            return fn();
        };
        return { step, steps };
    };

    test('signs in once, then reads each year in its own step', async () => {
        const { step, steps } = fakeStep();
        const tokens: string[] = [];
        let calls = 0;

        const summary = await syncProfitAndLossByYear(
            step,
            async () => 'token-1',
            (token) => {
                tokens.push(token);
                return async () => {
                    calls++;
                    return report();
                };
            },
            NOW
        );

        expect(steps.map((s) => s.name)).toEqual([
            'authenticate',
            'sync-2021',
            'sync-2022',
            'sync-2023',
            'sync-2024',
            'sync-2025',
            'sync-2026',
        ]);
        expect(tokens).toEqual(['token-1']);
        expect(calls).toBe(72);
        expect(summary).toMatchObject({ stoppedAt: null });
        expect(summary.synced).toHaveLength(72);
        expect(await models.monthlyProfitAndLoss.findMany()).toHaveLength(72);
    });

    test('gives each year a timeout and backs off before retrying it', async () => {
        const { step, steps } = fakeStep();
        await syncProfitAndLossByYear(step, async () => 't', () => async () => report(), NOW);

        const year = steps.find((s) => s.name === 'sync-2026')!.options;
        expect(year.timeout).toBeGreaterThanOrEqual(60 * 1000);
        expect(year.retries).toBeGreaterThan(0);
        // Waits at least a minute before the first retry, longer after that.
        expect(year.retryPolicy!(1)).toBeGreaterThanOrEqual(60 * 1000);
        expect(year.retryPolicy!(2)).toBeGreaterThan(year.retryPolicy!(1));
    });

    test("stops at Zoho's daily limit without starting the later years", async () => {
        const { step, steps } = fakeStep();
        const limit = new ZohoApiError('/reports/profitandloss', 429, '{"code":45,"message":"call rate limit"}');

        const summary = await syncProfitAndLossByYear(
            step,
            async () => 't',
            () => async (_path, query = {}) => {
                if (query.from_date === '2022-03-01') throw limit;
                return report();
            },
            NOW
        );

        expect(summary.stoppedAt).toBe('2022-03');
        expect(summary.synced).toHaveLength(14);
        expect(steps.map((s) => s.name)).toEqual(['authenticate', 'sync-2021', 'sync-2022']);
    });

    test("fails the year on Zoho's per-minute block, for the step to retry", async () => {
        const { step } = fakeStep();
        const blocked = new ZohoApiError(
            '/reports/profitandloss',
            429,
            '{"code":43,"message":"For security reasons you have been blocked for some time as you have exceeded the maximum number of requests per minute."}'
        );

        await expect(
            syncProfitAndLossByYear(step, async () => 't', () => async () => {
                throw blocked;
            }, NOW)
        ).rejects.toThrow(/code":43/);
    });
});

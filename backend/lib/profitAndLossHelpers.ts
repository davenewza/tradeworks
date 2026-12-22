import { models } from '@teamkeel/sdk';
import { ZohoFeeCtx, getZohoAccessToken } from './zohoChannelFeeHelpers';
import { ZohoApiError, ZohoGet } from './zohoInventoryApi';

// Mirrors Zoho Books' Profit and Loss report into MonthlyProfitAndLoss, one
// month per call (see profitAndLoss.keel).

// Read-only access to Zoho Books reports. Granted to the app's Zoho client
// separately from the other scopes it uses.
export const ZOHO_REPORTS_SCOPE = 'ZohoBooks.reports.READ';

// The first month in our Zoho Books. Every sync reads every month from here
// to the month in progress, so all of history stays in step with the books:
// one Zoho call per month (72 at the end of 2026, 12 more each year) against
// the quota shared with the Takealot integration. Zoho's report API has no
// multi-period form (compare_with is rejected), so it can't be fewer.
// Zoho rejects a report range that starts before the org's books do.
export const PROFIT_AND_LOSS_FIRST_MONTH = '2021-01';

// Spacing between Zoho calls, to stay under the per-minute cap.
const CALL_SPACING_MS = 350;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Months ───────────────────────────────────────────────────────────────────

export interface ReportMonth {
    // 'YYYY-MM'
    monthKey: string;
    // First and last day, 'YYYY-MM-DD', as the report's from_date and to_date.
    fromDate: string;
    toDate: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

// Every month from `firstMonth` ('YYYY-MM') to the month `today` falls in
// (UTC), oldest first.
export function reportMonths(firstMonth: string, today: Date): ReportMonth[] {
    const match = /^(\d{4})-(\d{2})$/.exec(firstMonth);
    if (!match) throw new Error(`First month "${firstMonth}" is not YYYY-MM`);
    const start = Number(match[1]) * 12 + Number(match[2]) - 1;
    const end = today.getUTCFullYear() * 12 + today.getUTCMonth();
    const months: ReportMonth[] = [];
    for (let index = start; index <= end; index++) {
        const first = new Date(Date.UTC(Math.floor(index / 12), index % 12, 1));
        const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
        const y = first.getUTCFullYear();
        const m = pad(first.getUTCMonth() + 1);
        months.push({
            monthKey: `${y}-${m}`,
            fromDate: `${y}-${m}-01`,
            toDate: `${y}-${m}-${pad(last.getUTCDate())}`,
        });
    }
    return months;
}

// ─── Parsing the report ───────────────────────────────────────────────────────

export interface ProfitAndLossFigures {
    revenue: number;
    costOfGoodsSold: number;
    grossProfit: number;
    operatingExpenses: number;
    operatingProfit: number;
    nonOperatingIncome: number;
    nonOperatingExpenses: number;
    netProfit: number;
}

// Zoho's report is a tree of sections, each with a name, a total and its
// accounts or sub-sections under account_transactions. Sections are found by
// heading, wherever they sit in the tree, so a change in nesting doesn't
// matter; a renamed heading does, and fails the sync loudly rather than
// writing zeroes.
const SECTION_HEADINGS: Record<keyof ProfitAndLossFigures, string[]> = {
    revenue: ['operatingincome'],
    costOfGoodsSold: ['costofgoodssold'],
    grossProfit: ['grossprofit'],
    operatingExpenses: ['operatingexpense', 'operatingexpenses'],
    operatingProfit: ['operatingprofit'],
    nonOperatingIncome: ['nonoperatingincome'],
    nonOperatingExpenses: ['nonoperatingexpense', 'nonoperatingexpenses'],
    netProfit: ['netprofitloss', 'netprofit', 'netloss'],
};

// Without these the row means nothing. The rest are absent from a month that
// had nothing in them, and count as zero.
const REQUIRED: (keyof ProfitAndLossFigures)[] = ['revenue', 'grossProfit', 'netProfit'];

const normaliseHeading = (name: string) => name.toLowerCase().replace(/[^a-z]/g, '');

// Zoho sends amounts as numbers, or as formatted strings ("12,345.67").
export function parseAmount(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/[^0-9.\-]/g, '');
    if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
}

export function parseProfitAndLoss(body: any): ProfitAndLossFigures {
    const totals = new Map<string, number>();
    const headings: string[] = [];

    const walk = (nodes: unknown) => {
        if (!Array.isArray(nodes)) return;
        for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            const { name, total, account_transactions } = node as Record<string, unknown>;
            if (typeof name === 'string') {
                headings.push(name);
                const key = normaliseHeading(name);
                const amount = parseAmount(total);
                // The first (outermost) section with a heading wins: an account
                // named like a section further down mustn't override it.
                if (amount !== null && !totals.has(key)) totals.set(key, amount);
            }
            walk(account_transactions);
        }
    };
    walk(body?.profit_and_loss);

    const figures = {} as ProfitAndLossFigures;
    const missing: string[] = [];
    for (const field of Object.keys(SECTION_HEADINGS) as (keyof ProfitAndLossFigures)[]) {
        const found = SECTION_HEADINGS[field].map((h) => totals.get(h)).find((v) => v !== undefined);
        if (found === undefined && REQUIRED.includes(field)) missing.push(field);
        figures[field] = found ?? 0;
    }
    if (missing.length > 0) {
        throw new Error(
            `Zoho's Profit and Loss report has no section for ${missing.join(', ')}. ` +
                `Headings found: ${headings.slice(0, 30).join(' | ') || '(none)'}`
        );
    }
    return figures;
}

// ─── Fetch and store ──────────────────────────────────────────────────────────

// A GET against the Zoho Books API: a path under /books/v3 and its query.
export function zohoBooksGet(ctx: ZohoFeeCtx, accessToken: string): ZohoGet {
    return async (path, query = {}) => {
        await sleep(CALL_SPACING_MS);
        const params = new URLSearchParams({ organization_id: ctx.env.ZOHO_BOOKS_ORG_ID, ...query });
        const res = await fetch(`${ctx.env.ZOHO_BOOKS_BASE_URL}${path}?${params}`, {
            method: 'GET',
            headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
        });
        if (!res.ok) throw new ZohoApiError(path, res.status, await res.text());
        return res.json();
    };
}

export async function fetchMonthlyProfitAndLoss(get: ZohoGet, month: ReportMonth): Promise<ProfitAndLossFigures> {
    const body = await get('/reports/profitandloss', { from_date: month.fromDate, to_date: month.toDate });
    return parseProfitAndLoss(body);
}

export async function saveMonthlyProfitAndLoss(
    month: ReportMonth,
    figures: ProfitAndLossFigures,
    now: Date
): Promise<void> {
    const values = {
        ...figures,
        // Date fields are UTC days, so parse the day as UTC midnight.
        month: new Date(`${month.fromDate}T00:00:00.000Z`),
        synchronisedAt: now,
    };
    const existing = await models.monthlyProfitAndLoss.findOne({ monthKey: month.monthKey });
    if (existing) {
        await models.monthlyProfitAndLoss.update({ id: existing.id }, values);
    } else {
        await models.monthlyProfitAndLoss.create({ monthKey: month.monthKey, ...values });
    }
}

export interface ProfitAndLossMonthResult {
    monthKey: string;
    revenue: number;
    grossProfit: number;
    netProfit: number;
}

export interface ProfitAndLossSyncSummary {
    synced: ProfitAndLossMonthResult[];
    // Set when Zoho's daily quota ran out part-way: the months before it are
    // stored, the rest are left as they were.
    stoppedAt: string | null;
}

// Reads each month from Zoho and stores it, oldest first. A daily rate limit
// stops the run without failing it, keeping the months already read; any
// other error fails it.
export async function syncProfitAndLoss(
    get: ZohoGet,
    months: ReportMonth[],
    now: Date
): Promise<ProfitAndLossSyncSummary> {
    const synced: ProfitAndLossMonthResult[] = [];
    for (const month of months) {
        let figures: ProfitAndLossFigures;
        try {
            figures = await fetchMonthlyProfitAndLoss(get, month);
        } catch (e) {
            if (e instanceof ZohoApiError && e.isDailyRateLimit) {
                return { synced, stoppedAt: month.monthKey };
            }
            throw e;
        }
        await saveMonthlyProfitAndLoss(month, figures, now);
        synced.push({
            monthKey: month.monthKey,
            revenue: figures.revenue,
            grossProfit: figures.grossProfit,
            netProfit: figures.netProfit,
        });
    }
    return { synced, stoppedAt: null };
}

export async function runProfitAndLossSync(ctx: ZohoFeeCtx, now: Date) {
    const token = await getZohoAccessToken(ctx, ZOHO_REPORTS_SCOPE);
    return syncProfitAndLoss(zohoBooksGet(ctx, token), reportMonths(PROFIT_AND_LOSS_FIRST_MONTH, now), now);
}

const rand = (n: number) =>
    `R ${n.toLocaleString('en-ZA', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

// The months a run stored, for the flow's closing table.
export function profitAndLossSummaryRows(summary: ProfitAndLossSyncSummary) {
    return summary.synced.map((m) => ({
        Month: m.monthKey,
        Revenue: rand(m.revenue),
        'Gross profit': rand(m.grossProfit),
        'Net profit': rand(m.netProfit),
    }));
}

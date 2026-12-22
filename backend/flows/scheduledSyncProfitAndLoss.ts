import { ScheduledSyncProfitAndLoss } from '@teamkeel/sdk';
import {
    PROFIT_AND_LOSS_MONTHS_NIGHTLY,
    profitAndLossSummaryRows,
    runProfitAndLossSync,
} from '../lib/profitAndLossHelpers';

// Nightly profit and loss refresh, unattended: this month and the two before
// it, since late bills, freight allocations and journals keep moving recent
// months after they close.
export default ScheduledSyncProfitAndLoss({}, async (ctx) => {
    const summary = await ctx.step('sync-profit-and-loss', async () => {
        return await runProfitAndLossSync(ctx, PROFIT_AND_LOSS_MONTHS_NIGHTLY, new Date());
    });

    if (summary.stoppedAt) {
        console.log(`Zoho daily API limit reached at ${summary.stoppedAt}; later months left as they were`);
    }

    return ctx.complete({
        title: summary.stoppedAt
            ? `Profit and loss: ${summary.synced.length} month(s) synced, stopped at ${summary.stoppedAt} (Zoho daily limit)`
            : `Profit and loss: ${summary.synced.length} month(s) synced`,
        content: [ctx.ui.display.table({ data: profitAndLossSummaryRows(summary) })],
    });
});

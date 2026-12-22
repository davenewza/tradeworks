import { ScheduledSyncProfitAndLoss } from '@teamkeel/sdk';
import {
    profitAndLossSummaryRows,
    runProfitAndLossSync,
} from '../lib/profitAndLossHelpers';

// Nightly profit and loss refresh, unattended: every month of the books, so a
// late bill, freight allocation or journal in any month shows up the next day.
export default ScheduledSyncProfitAndLoss({}, async (ctx) => {
    const summary = await ctx.step('sync-profit-and-loss', async () => {
        return await runProfitAndLossSync(ctx, new Date());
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

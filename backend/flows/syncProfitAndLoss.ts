import { SyncProfitAndLoss, FlowConfig } from '@teamkeel/sdk';
import {
    PROFIT_AND_LOSS_MONTHS_MANUAL,
    profitAndLossSummaryRows,
    runProfitAndLossSync,
} from '../lib/profitAndLossHelpers';

const config = {
    title: 'Sync profit and loss',
    description: 'Pull the monthly Profit and Loss report from Zoho Books',
    stages: [
        { name: 'Confirm', key: 'confirm' },
        { name: 'Complete', key: 'complete' },
    ],
} as const satisfies FlowConfig;

// The on-demand run of the nightly ScheduledSyncProfitAndLoss, reaching back
// further: for the first import, or after correcting older months in Zoho.
export default SyncProfitAndLoss(config, async (ctx) => {
    await ctx.ui.page('confirm', {
        stage: 'confirm',
        title: 'Sync profit and loss from Zoho Books',
        content: [
            ctx.ui.display.markdown({
                content: [
                    `This reads Zoho Books' **Profit and Loss** report for each of the last **${PROFIT_AND_LOSS_MONTHS_MANUAL} months**, including this one, and replaces what is stored for them. The Profit dashboard charts these figures.`,
                    '',
                    `It costs one call per month (${PROFIT_AND_LOSS_MONTHS_MANUAL} in all) from the Zoho quota we share with the Takealot integration. The nightly sync already re-reads the last few months, so run this only for a first import or after correcting an older month in Zoho.`,
                ].join('\n'),
            }),
        ],
        actions: [{ label: 'Start synchronisation', value: 'start', mode: 'primary' }],
    });

    const summary = await ctx.step('sync-profit-and-loss', async () => {
        return await runProfitAndLossSync(ctx, PROFIT_AND_LOSS_MONTHS_MANUAL, new Date());
    });

    return ctx.complete({
        stage: 'complete',
        title: 'Profit and loss synced',
        description: summary.stoppedAt
            ? `${summary.synced.length} month(s) synced. Zoho's daily API limit was reached at ${summary.stoppedAt}; run this again tomorrow for the rest.`
            : `${summary.synced.length} month(s) synced.`,
        content: [ctx.ui.display.table({ data: profitAndLossSummaryRows(summary) })],
    });
});

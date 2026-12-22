import { SyncProfitAndLoss, FlowConfig } from '@teamkeel/sdk';
import {
    PROFIT_AND_LOSS_FIRST_MONTH,
    ProfitAndLossStep,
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

// The on-demand run of the nightly ScheduledSyncProfitAndLoss: for the first
// import, or to see a correction made in Zoho today.
export default SyncProfitAndLoss(config, async (ctx) => {
    await ctx.ui.page('confirm', {
        stage: 'confirm',
        title: 'Sync profit and loss from Zoho Books',
        content: [
            ctx.ui.display.markdown({
                content: [
                    `This reads Zoho Books' **Profit and Loss** report for **every month since ${PROFIT_AND_LOSS_FIRST_MONTH}**, including this one, and replaces what is stored for them. The Profit dashboard charts these figures.`,
                    '',
                    'It costs one call per month from the Zoho quota we share with the Takealot integration. The same sync runs every night, so run this only for a first import or to see a correction made in Zoho today.',
                ].join('\n'),
            }),
        ],
        actions: [{ label: 'Start synchronisation', value: 'start', mode: 'primary' }],
    });

    const step: ProfitAndLossStep = (name, options, fn) => ctx.step(name, options, fn as never) as never;
    const summary = await runProfitAndLossSync(step, ctx, new Date());

    return ctx.complete({
        stage: 'complete',
        title: 'Profit and loss synced',
        description: summary.stoppedAt
            ? `${summary.synced.length} month(s) synced. Zoho's daily API limit was reached at ${summary.stoppedAt}; run this again tomorrow for the rest.`
            : `${summary.synced.length} month(s) synced.`,
        content: [ctx.ui.display.table({ data: profitAndLossSummaryRows(summary) })],
    });
});

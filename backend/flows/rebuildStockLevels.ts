import { RebuildStockLevels } from '@teamkeel/sdk';
import { rebuildStockLevels } from '../lib/stockLevelHelpers';

// Manual rebuild of the weekly stock levels behind the Stock levels dashboard:
// the same work ScheduledSyncStock does each night after refreshing stock, for
// when it can't wait. Reads only local tables, so it costs nothing against the
// shared Zoho API quota and is safe to re-run.
export default RebuildStockLevels({}, async (ctx) => {
    const now = new Date();

    const levels = await ctx.step('rebuild-stock-levels', async () => {
        return await rebuildStockLevels(now, now);
    });

    return ctx.complete({
        title: 'Stock levels rebuilt',
        content: [
            ctx.ui.display.keyValue({
                data: [
                    { key: 'Products', value: levels.products },
                    { key: 'Weekly readings kept', value: levels.readings },
                    { key: 'Weeks estimated from sales and bills', value: levels.estimated },
                    { key: 'Weeks projected', value: levels.projected },
                ],
            }),
        ],
    });
});

import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, test } from 'vitest';

// Guards on the hand-written Console chart configs in tools/_charts.json.
const charts: { id: string; name: string; config: string }[] = JSON.parse(
    readFileSync(join(__dirname, '..', 'tools', '_charts.json'), 'utf8')
);

describe('Console chart configs', () => {
    // The Console labels a time axis itself (by granularity) and leaves the
    // axis type to Vega, which treats it as nominal, so an x-axis format is
    // read as a number format. A date format such as "%b %Y" is then invalid
    // and the chart draws nothing at all.
    test.each(charts.filter((c) => JSON.parse(c.config).query?.timeDimensions?.some((t: any) => t.granularity)))(
        'time-series chart "$name" leaves its x-axis format to the Console',
        (chart) => {
            expect(JSON.parse(chart.config).settings.xAxis?.format ?? '').toBe('');
        }
    );
});

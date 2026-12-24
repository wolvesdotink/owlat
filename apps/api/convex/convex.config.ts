import { defineApp } from 'convex/server';
import betterAuth from './betterAuth/convex.config';
import rateLimiter from '@convex-dev/rate-limiter/convex.config';
import workpool from '@convex-dev/workpool/convex.config';
import './plugins/plugins.generated';
import { installBundledPluginComponents } from './plugins/components.generated';

const app = defineApp();
installBundledPluginComponents(app);
app.use(betterAuth);
app.use(rateLimiter);

// Email workpools: two, so a campaign's queue never blocks transactional mail.
// Their sizes (sends in flight, not a rate) live in delivery/workpool.ts.
app.use(workpool, { name: 'transactionalEmailPool' });
app.use(workpool, { name: 'campaignEmailPool' });

// Saved-block rerender pool. Reactively re-renders consumer
// `htmlContent` after a saved block's content changes. Lower parallelism than
// send pools — these batches re-render a small set of templates per job.
app.use(workpool, { name: 'rerenderBlocksPool' });

export default app;

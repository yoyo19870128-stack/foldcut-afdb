import { deduplicate } from './afdb-core.mjs';

self.onmessage = (event) => {
  try {
    const { items, settings } = event.data;
    const result = deduplicate(items, settings, (progress) => self.postMessage({ type: 'progress', progress }));
    const { edges, ...summary } = result;
    self.postMessage({ type: 'result', result: { ...summary, edgeCount: result.count?.edges ?? edges?.length ?? 0 } });
  } catch (error) {
    self.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) });
  }
};

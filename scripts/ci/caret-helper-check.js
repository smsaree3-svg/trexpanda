'use strict';

// Windows CI: start the real caret helper (PowerShell + compiled C#) and make
// sure it compiles, says "ready" and answers a query with a well-formed line.
// A CI runner has no focused text box, so "no caret" (null) is the expected
// answer; what matters is that the helper runs and the protocol works.
const { CaretLocator } = require('../../src/caret');

(async () => {
  const loc = new CaretLocator();
  if (!loc.available()) { console.log('Not Windows: skipped.'); return; }
  loc.start();
  const t0 = Date.now();
  while (!loc.ready && !loc.failed && Date.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 100));
  if (!loc.ready) { console.error('Caret helper did not start (failed=' + loc.failed + ').'); process.exit(1); }
  console.log('Caret helper ready after ' + (Date.now() - t0) + ' ms');
  const t1 = Date.now();
  const answer = await loc.query(5000);
  console.log('Query answered in ' + (Date.now() - t1) + ' ms:', answer);
  if (loc.failed) { console.error('Helper exited while answering.'); process.exit(1); }
  if (loc.waiting.length) { console.error('Query timed out.'); process.exit(1); }
  loc.stop();
})();

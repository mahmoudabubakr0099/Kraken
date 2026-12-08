// Compatibility shim: recent Node versions treat positional --test arguments
// as glob patterns, so `node --test tests/` would try to execute this directory
// itself. Resolving it to this file keeps the documented command working while
// every test file stays independently runnable.
import './core-fsx.test.mjs';
import './core-render.test.mjs';
import './core-manifest.test.mjs';
import './core-secrets.test.mjs';
import './core-rollback.test.mjs';
import './core-jsonc.test.mjs';
import './core-report.test.mjs';
import './ui-prompt.test.mjs';
import './cli-args.test.mjs';
import './vendor-hygiene.test.mjs';
import './bridge-merge.test.mjs';
import './verify-parse.test.mjs';
import './build-fixes.test.mjs';
import './skill-install.test.mjs';

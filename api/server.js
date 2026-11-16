/**
 * The entry file. Point your host's "startup file" here, or run `npm start`.
 *
 * Deploying this folder as it is from the repository is enough — there is no
 * build step. This loads api/.env, then runs the TypeScript source directly
 * through tsx; the React app it serves is already built, in public/.
 *
 * No top-level `await`, deliberately: hosts that run Node behind LiteSpeed
 * (Hostinger among them) load the entry file with require(), and Node refuses
 * to require() an ES module that awaits at the top level
 * (ERR_REQUIRE_ASYNC_MODULE). The server is started by a plain import()
 * instead, and a failure to start is reported rather than swallowed.
 */
import './load-env.js';
import { register } from 'tsx/esm/api';

register();
import('./src/main.ts').catch((error) => {
  console.error('The server failed to start:', error);
  process.exit(1);
});

/**
 * The entry file. Point your host's "startup file" here, or run `npm start`.
 *
 * Deploying this folder as it is from the repository is enough — there is no
 * build step. This loads api/.env, then runs the TypeScript source directly
 * through tsx; the React app it serves is already built, in public/.
 */
import './load-env.js';
import { register } from 'tsx/esm/api';

register();
await import('./src/main.ts');

// A seller takes new orders only on a deployment whose node build has a proven execution window. The packaged record names a build
// without one, so a test that wants a sale starts its seller with `onWindowDeployment`, on the practice deployment of the seller's
// own tests. The hook serves the seller host's read of that record and no other module. Import this file before the seller host.
import * as moduleApi from 'node:module';
moduleApi.register(new URL('../../../dacs-seller/test/helpers/order-deployment-hook.mjs', import.meta.url));

export { onWindowDeployment } from '../../../dacs-seller/test/helpers/order-deployment.mjs';

// Preload with only the host's order deployment hook, for a child without a guard fixture. It changes no switch: a host still reads the
// packaged record unless its start runs in onWindowDeployment (order-deployment.mjs).
import { register } from 'node:module';

register('./order-deployment-hook.mjs', import.meta.url);

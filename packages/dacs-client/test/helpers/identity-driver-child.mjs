// The service, seller and test wallet outlive this driver. Each call waits for its own answer.
import { once } from 'node:events';
import { driveCompletedPublicPurchase } from '../../src/drive-completed-public-purchase.mjs';

const [{ input, methods }] = await once(process, 'message');
let token;
const remote = method => async (...args) => {
  process.send({ method, args });
  const [reply] = await once(process, 'message');
  if (method === 'prepare') token = reply.token;
  return reply.result;
};
try {
  await driveCompletedPublicPurchase({
    ...input,
    wallet: { getPublicAccount: remote('getPublicAccount'), request: remote('request') },
    purchaseService: Object.fromEntries(methods.map(name => [name, remote(name)])),
    protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: remote('observeReportedPayment') },
    handoffTokenFor: () => token,
    authorizePaidSend: remote('authorizePaidSend'),
  });
  process.send({ done: true });
} catch (error) {
  process.send({ code: error.code, message: error.message });
}

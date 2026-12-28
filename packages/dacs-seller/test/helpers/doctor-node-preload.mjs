// Preloaded with --import into a doctor test child: every outbound connection is refused, and the process fetch is a scripted
// TP-1 node that answers the doctor's identity, balance and node build reads. Never shipped.
import { doctorNode } from './doctor-world.mjs';
import { installNoNetworkTrap } from './no-network-trap.mjs';

installNoNetworkTrap();
globalThis.fetch = doctorNode().fetch;

// Private brands for the keyless seller path. The package ships this module but
// does not export it, so only SDK modules can brand an object or look one up.
// A keyless effect boundary is one registered here with the stop of a guarded
// session-key registry; nothing else marks a boundary keyless.
const admittedBindings = new WeakSet();
const wireWrapperRegistries = new WeakMap();
const signerRegistries = new WeakMap();
const guardedRegistries = new WeakSet();
const boundaryStopRegistries = new WeakMap();
const registryApprovalPorts = new WeakMap();
const boundaryStops = new WeakMap();

/** Marks an admitted TP-1 binding and returns it. */
export const brandBinding = (binding) => { admittedBindings.add(binding); return binding; };
/** Whether `binding` was marked by brandBinding. */
export const isBrandedBinding = (binding) => admittedBindings.has(binding);

/** Records the seller-wire signer `wrapper` against the registry of `sessionSigner` and returns `wrapper`.
 * @throws {TypeError} keyless_signer_invalid unless `sessionSigner` came from a guarded registry's signerFor. */
export function brandWireWrapper(wrapper, sessionSigner) {
  const registry = signerRegistries.get(sessionSigner);
  if (!registry) throw new TypeError('keyless_signer_invalid');
  wireWrapperRegistries.set(wrapper, registry);
  return wrapper;
}
/** Whether `wrapper` was recorded by brandWireWrapper. */
export const isWireWrapper = (wrapper) => wireWrapperRegistries.has(wrapper);
/** The registry a wrapper was recorded against, or undefined. */
export const registryOfWireWrapper = (wrapper) => wireWrapperRegistries.get(wrapper);

/** Records a signer a guarded registry's signerFor returned, and returns it. */
export const brandRegistrySigner = (signer, registry) => { signerRegistries.set(signer, registry); return signer; };
/** The registry that returned `signer`, or undefined. */
export const registryOfSigner = (signer) => signerRegistries.get(signer);

/** Records a registry made by the session-key factory with its `boundaryStop`; a guarded one can then take approval ports. */
export function registerRegistry(registry, boundaryStop, guarded) {
  boundaryStopRegistries.set(boundaryStop, registry);
  if (guarded) { guardedRegistries.add(registry); registryApprovalPorts.set(registry, new WeakSet()); }
}
/** The registry whose `boundaryStop` is `stop`, or undefined. */
export const registryOfBoundaryStop = (stop) => boundaryStopRegistries.get(stop);
/** Whether `registry` is a guarded session-key registry. */
export const isGuardedRegistry = (registry) => guardedRegistries.has(registry);

/** Records `port` as an approval port the guarded `registry` accepts at start. Registering the same port again changes nothing.
 * @throws {TypeError} keyless_registry_invalid for any other registry; keyless_approval_invalid unless `read` and `readForStart` are functions. */
export function registerApprovalPort(registry, port) {
  const ports = registryApprovalPorts.get(registry);
  if (!ports) throw new TypeError('keyless_registry_invalid');
  if (typeof port?.read !== 'function' || typeof port.readForStart !== 'function') throw new TypeError('keyless_approval_invalid');
  ports.add(port);
}
/** Whether `port` was registered for `registry`. */
export const isRegisteredApprovalPort = (registry, port) => registryApprovalPorts.get(registry)?.has(port) === true;

/** Marks `boundary` keyless with the `boundaryStop` of a guarded registry. Registering the same pair again changes nothing.
 * @throws {TypeError} keyless_boundary_invalid for a non-object; keyless_stop_invalid for any other stop;
 * keyless_boundary_registered when the boundary already has another stop. */
export function registerBoundaryStop(boundary, stopSession) {
  if (typeof boundary !== 'object' || boundary === null) throw new TypeError('keyless_boundary_invalid');
  if (!guardedRegistries.has(boundaryStopRegistries.get(stopSession))) throw new TypeError('keyless_stop_invalid');
  const registered = boundaryStops.get(boundary);
  if (registered !== undefined && registered !== stopSession) throw new TypeError('keyless_boundary_registered');
  boundaryStops.set(boundary, stopSession);
}
/** Whether `boundary` was registered by registerBoundaryStop. */
export const isKeylessBoundary = (boundary) => boundaryStops.has(boundary);
/** The stop a keyless boundary was registered with, or undefined. */
export const stopSessionOfBoundary = (boundary) => boundaryStops.get(boundary);

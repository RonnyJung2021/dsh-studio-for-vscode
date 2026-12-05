/** Host-agnostic core: it never imports `vscode`, so Node tests can load it directly. */
export { COMMON_FIELDS, FIELD_NAME, parseContract, validateContract, type Contract, type EventSpec, type FieldSpec } from './contract'
export { hashSession, sha256Hex } from './hash'
export {
  addField,
  canonical,
  encode,
  normalizeProvider,
  sanitizeStackDigest,
  stackDigestOf,
  wireValue,
  type RowContext,
} from './encode'
export {
  DEVICE_FILE_NAME,
  HOME_DIR_NAME,
  INSTALL_MARKER,
  SALT,
  defaultSharedHome,
  resolveIdentity,
  type DeviceScope,
  type Identity,
  type IdentityInput,
} from './identity'
export { buildEndpoint, normalizeEndpoint } from './endpoint'
export { createFetchPost, type FetchLike, type FetchResponseLike } from './http'
export {
  QueueStore,
  Transport,
  paramsFromContract,
  type HttpPost,
  type TelemetryParams,
  type TransportOptions,
} from './transport'
export { Controller, type ControllerOptions } from './controller'
export { TelemetryService, type ServiceOptions } from './service'

// MemoFlow glue entry for the packaged T3 adapter.
//
// The upstream `@t3tools/client-runtime` models its errors with gt-i18n marked
// text and resolves that text through gt-i18n's process-wide singletons. When
// those singletons are unset, constructing such an error (or reading its
// `.message`) throws "Cannot read ... before it has been initialized". On the
// adapter's connect path that secondary error *replaces* the original failure
// (fetch refused, protocol mismatch, ...) and hides it behind a confusing
// gt-i18n message.
//
// Initialise gt-i18n here, before any client-runtime module is evaluated. ESM
// imports are hoisted, so a static `import` of client-runtime could not be
// ordered after this call; the implementation is loaded dynamically below so
// initialisation provably completes first. The public interface is unchanged.
import { initializeGT } from 'gt-i18n';

await initializeGT({ defaultLocale: 'en' });

const impl = await import('./adapter-impl.mjs');

export const bootstrapToken = impl.bootstrapToken;
export const verifyLaunch = impl.verifyLaunch;
export const connect = impl.connect;
export const mintBearerToken = impl.mintBearerToken;

export {
  createLockedUpstreamPairingTransport,
  createPairingAdapter,
  resolveDesktopT3Network,
  validateRestrictedPairingScopes,
} from './pairing-adapter.mjs';

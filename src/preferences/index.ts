import type { ZoteroNeoPublicApi } from '../addon';

// Zotero destroys this compartment on Preferences unload. The add-on owns I/O cleanup.
(Zotero as typeof Zotero & { Neo?: ZoteroNeoPublicApi }).Neo?.initializePreferencesPane(document);

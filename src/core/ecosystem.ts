import type { EcosystemCommandApi } from './ecosystem-commands';
import type { ReaderSelectionApi } from './contracts';
import type { CapabilityRegistry } from './ecosystem-capabilities';
import type { EcosystemJumpPort } from './ecosystem-jump';
import type {
  ReaderOverlayOwnerDefinition,
  ReaderSidebarSectionDefinition,
} from './ecosystem-reader';

export interface EcosystemReader extends ReaderSelectionApi {
  registerSidebarSection(section: ReaderSidebarSectionDefinition): () => void;
  registerOverlayOwner(owner: ReaderOverlayOwnerDefinition): () => void;
}

export interface NeoEcosystemHost extends CapabilityRegistry, EcosystemCommandApi {
  readonly version: 1;
  readonly reader: EcosystemReader;
  readonly jump: EcosystemJumpPort;
}

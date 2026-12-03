import type { Logger } from '../core/logging';
import type { ModuleFlags } from '../core/module-catalog';
import { BuiltinModuleRuntime } from '../core/module-runtime';
import type { PreferenceReader } from '../core/preferences';
import { actionsForBindingMode } from '../input/binding-capabilities';
import { parseBindingKey } from '../input/bindings';
import { actionContribution, BUILTIN_MODULES } from '.';

const builtinModulePolicy = {
  descriptions: BUILTIN_MODULES,
  actionContribution,
  actionsForBindingMode,
  parseBindingKey,
};

export function createBuiltinModuleRuntime(
  preferences: PreferenceReader,
  logger: Logger,
  applied?: ModuleFlags,
): BuiltinModuleRuntime {
  return new BuiltinModuleRuntime(preferences, logger, builtinModulePolicy, applied);
}

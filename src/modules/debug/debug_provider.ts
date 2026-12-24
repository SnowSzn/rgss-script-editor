import * as vscode from 'vscode';
import { DebugSessionContext, RgssDebugAdapter } from './rgss_debug_adapter';

export const RGSS_DEBUG_TYPE = 'rgss';

/**
 * Provides a zero-config default `rgss` debug configuration when pressing F5
 * without a `.vscode/launch.json`.
 */
export class RgssDebugConfigurationProvider
  implements vscode.DebugConfigurationProvider
{
  resolveDebugConfiguration(
    _folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    if (!config.type && !config.request && !config.name) {
      return {
        type: RGSS_DEBUG_TYPE,
        name: 'Debug RGSS Game (MKXP-Z)',
        request: 'launch',
        stopOnEntry: false,
      };
    }

    if (!config.request) {
      config.request = 'launch';
    }
    if (!config.name) {
      config.name = 'Debug RGSS Game (MKXP-Z)';
    }

    return config;
  }
}

/**
 * Creates an inline `RgssDebugAdapter` instance for each `rgss` debug session.
 */
export class RgssDebugAdapterDescriptorFactory
  implements vscode.DebugAdapterDescriptorFactory
{
  private readonly _getContext: () => DebugSessionContext;

  constructor(getContext: () => DebugSessionContext) {
    this._getContext = getContext;
  }

  createDebugAdapterDescriptor(
    _session: vscode.DebugSession
  ): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
    return new vscode.DebugAdapterInlineImplementation(
      new RgssDebugAdapter(this._getContext)
    );
  }
}

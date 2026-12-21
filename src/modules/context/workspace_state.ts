import * as vscode from 'vscode';
import * as fileutils from '../utils/fileutils';

/**
 * Workspace state key prefix for persisting collapsed tree folders per project.
 */
const COLLAPSED_FOLDERS_STATE_PREFIX = 'rgssScriptEditor.collapsedFolders:';

/**
 * VS Code workspace state storage initialized on extension activation.
 */
let state: vscode.Memento | undefined = undefined;

/**
 * Initializes persistent workspace state storage from the extension context.
 * @param extensionContext Extension activation context.
 */
export function init(extensionContext: vscode.ExtensionContext): void {
  state = extensionContext.workspaceState;
}

/**
 * Builds the workspace state storage key for the given project folder path.
 * @param projectPath Absolute project folder path.
 * @returns Normalized storage key.
 */
function collapsedFoldersKey(projectPath: string): string {
  return `${COLLAPSED_FOLDERS_STATE_PREFIX}${fileutils.normalize(projectPath, 'linux')}`;
}

/**
 * Reads the persisted collapsed folder relative paths for the given project.
 * @param projectPath Absolute project folder path.
 * @returns Array of normalized relative folder paths.
 */
export function getCollapsedFolders(projectPath: string): string[] {
  if (!state) {
    return [];
  }
  return state.get<string[]>(collapsedFoldersKey(projectPath), []);
}

/**
 * Persists the collapsed folder relative paths for the given project.
 * @param projectPath Absolute project folder path.
 * @param folders Array of normalized relative folder paths.
 */
export async function setCollapsedFolders(
  projectPath: string,
  folders: readonly string[]
): Promise<void> {
  if (!state) {
    return;
  }
  await state.update(collapsedFoldersKey(projectPath), [...folders]);
}

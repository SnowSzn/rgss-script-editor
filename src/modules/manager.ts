import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as context from './context/vscode_context';
import * as workspaceState from './context/workspace_state';
import * as strings from './utils/strings';
import { FileSystemWatcher } from './utils/filewatcher';
import { CompileObfuscation, Configuration } from './utils/configuration';
import { parseCommandTokens } from './utils/commandutils';
import { logger } from './utils/logger';
import { openFolder } from './processes/open_folder';
import { GameplayController } from './processes/gameplay_controller';
import { GameLaunchConfigError } from './processes/game_launchers';
import { RGSS_DEBUG_TYPE } from './debug/debug_provider';
import { DebugSessionContext } from './debug/rgss_debug_adapter';
import { DebugTransportServer } from './debug/debug_transport';
import {
  EditorSectionType,
  ControllerEditorMode,
  EditorSectionBase,
  ScriptsController,
} from './processes/scripts_controller';
import { ExtensionUI } from './ui/ui_extension';

/**
 * Editor section toggle load type.
 */
type ToggleLoadMatrix = Array<
  [EditorSectionBase, vscode.TreeItemCheckboxState | boolean]
>;

/**
 * Refresh options
 */
type RefreshOptions = {
  /**
   * Tree item to refresh.
   *
   * If ``undefined`` all items (tree root) are refreshed
   */
  treeItem?: EditorSectionBase;

  /**
   * Disables refreshing the load order file.
   */
  noLoadOrderRefresh?: boolean;
};

/**
 * Initializes manager resources that depend on the VS Code extension context.
 * @param extensionContext Extension activation context.
 */
export function init(extensionContext: vscode.ExtensionContext) {
  workspaceState.init(extensionContext);
}

/**
 * Extension extensionConfig.
 */
const extensionConfig: Configuration = new Configuration();

/**
 * Extension scripts controller.
 */
const extensionScripts: ScriptsController = new ScriptsController();

/**
 * Extension gameplay controller.
 */
const extensionGameplay: GameplayController = new GameplayController();

/**
 * Extension extensionUI.
 */
const extensionUI: ExtensionUI = new ExtensionUI();

/**
 * Extension scripts file system watcher
 */
const extensionScriptsWatcher: FileSystemWatcher = new FileSystemWatcher();

// Sets extension scripts file system watcher callbacks
extensionScriptsWatcher.onDidCreate((uri) => {
  watcherScriptOnDidCreate(uri);
});
extensionScriptsWatcher.onDidDelete((uri) => {
  watcherScriptOnDidDelete(uri);
});

/**
 * Extension game output file system watcher
 */
const extensionGameWatcher: FileSystemWatcher = new FileSystemWatcher();

// Sets extension game output file system watcher callbacks
extensionGameWatcher.onDidCreate((uri) => {
  watcherGameOutputOnDidCreate(uri);
});

/**
 * Extension scripts bundle file system watcher (Data/Scripts.{rxdata,rvdata,rvdata2})
 */
const extensionBundleWatcher: FileSystemWatcher = new FileSystemWatcher();
const BUNDLE_WATCHER_DEBOUNCE_MS = 300;
const BUNDLE_CHECK_RETRY_DELAY_MS = 250;
const BUNDLE_CHECK_MAX_RETRIES = 3;
let bundleWatcherDebounceTimer: NodeJS.Timeout | undefined;
let isInternalBundleOp = false;
let isScriptsExtracted = false;

extensionBundleWatcher.onDidChange((uri) => {
  scheduleBundleIntegrityCheck(uri);
});
extensionBundleWatcher.onDidCreate((uri) => {
  scheduleBundleIntegrityCheck(uri);
});

/**
 * Extension start logic.
 * @returns A promise.
 */
export async function restart() {
  logger.logInfo('Starting RGSS Script Editor...');
  let currentFolder = extensionConfig.getInfo();
  if (currentFolder) {
    // Folder is opened already, open it again to refresh configuration
    await setProjectFolder(currentFolder.projectFolderPath);
  } else {
    // No folder opened, falls to quickstart
    if (extensionConfig.configQuickstart()) {
      quickStart();
    } else {
      logger.logInfo('Quickstart is disabled!');
    }
  }
}

/**
 * Quickstart extension.
 * @returns A promise
 */
export async function quickStart() {
  let validFolders = fetchWorkspaceFolders();
  if (validFolders.length === 1) {
    // Opens the folder if there is only one valid
    let folder = validFolders[0];

    logger.logInfo(`Detected "${folder.name}" as a RPG Maker project!`);
    await setProjectFolder(folder.uri);
  } else if (validFolders.length > 1) {
    // Several valid RPG Maker projects were opened
    logger.logInfo(
      'Several valid RPG Maker folders were detected in the current workspace!'
    );

    vscode.window.showInformationMessage(strings.QUICK_START_INFO);

    extensionUI.control({ changeProjectFolder: true });
  } else {
    logger.logInfo(
      'No valid RPG Maker folder was detected in the current workspace'
    );
    extensionUI.hide();
  }
}

/**
 * Sets the extension working folder to the given one.
 *
 * If the folder is valid the promise is resolved and the folder is set as active.
 *
 * If the folder is invalid the promise is rejected.
 * @param projectFolder Project folder Uri.
 * @returns A promise.
 */
export async function setProjectFolder(projectFolder: vscode.Uri) {
  try {
    logger.logInfo(`Changing project folder to: "${projectFolder.fsPath}"...`);

    // If the folder is invalid an error is thrown
    const folder = await extensionConfig.update(projectFolder);

    // Updates logger
    logger.update(extensionConfig);

    // Update gameplay controller
    await extensionGameplay.update(extensionConfig);

    // Clean up any stale debug session folders left from prior crashes
    DebugTransportServer.cleanupStaleSessions(
      path.join(projectFolder.fsPath, '.rgss-script-editor', 'debug')
    );

    // Update scripts controller
    await extensionScripts.update(extensionConfig);

    // Update game filewatcher
    await extensionGameWatcher.update(
      new vscode.RelativePattern(
        extensionConfig.determineGameLogPath({ removeFilePart: true })!,
        Configuration.GAME_OUTPUT_FILE
      )
    );

    // Update bundle filewatcher (Data/Scripts.{rxdata,rvdata,rvdata2})
    clearBundleWatcherDebounce();
    const bundleFileUri = extensionConfig.determineBundleFilePath();
    if (bundleFileUri) {
      await extensionBundleWatcher.update(
        new vscode.RelativePattern(
          vscode.Uri.file(path.dirname(bundleFileUri.fsPath)),
          path.basename(bundleFileUri.fsPath)
        )
      );
    } else {
      await extensionBundleWatcher.dispose();
    }

    logger.logInfo(
      `Workspace folder "${folder.curProjectFolder.projectFolderName}" opened successfully!`
    );
    vscode.window.showInformationMessage(
      vscode.l10n.t(
        strings.SET_PROJECT_SUCCESS,
        folder.curProjectFolder.projectFolderName
      )
    );
    logger.logInfo(
      `RGSS Version detected: "${folder.curProjectFolder.rgssVersion}"`
    );

    // Updates extension context
    context.setOpenedProjectFolder(true);

    // Check bundle status before populating the tree view so VS Code displays
    // the "Extract Scripts" welcome view when scripts are not extracted yet
    // (even if a Scripts folder already exists on disk).
    const scriptsResponse = await extensionScripts.checkScripts();
    if (scriptsResponse === ScriptsController.SCRIPTS_EXTRACTED) {
      restoreCollapsedFolders();
      updateAllFoldersCollapsedContext();

      // Update scripts filewatcher
      await extensionScriptsWatcher.update(
        new vscode.RelativePattern(extensionConfig.determineScriptsPath()!, '**')
      );

      // Update extension's UI with the populated script tree
      await extensionUI.update({
        treeRoot: extensionScripts.root,
        statusBarOptions: {
          projectFolder: folder.curProjectFolder.projectFolderName,
        },
      });

      isScriptsExtracted = true;
      context.setExtractedScripts(true);
      logger.logInfo(
        'Scripts extraction has already been done previously for this project!'
      );

      // Always re-create the script loader to keep it up to date with extension updates
      if (!extensionConfig.configRecreateScriptLoader()) {
        logger.logWarning(
          'The setting "rgssScriptEditor.extension.recreateScriptLoader" is deprecated and ignored; the script loader is now always re-created automatically.'
        );
      }
      logger.logInfo('Re-creating script loader...');
      isInternalBundleOp = true;
      let loaderResponse: number;
      try {
        loaderResponse = await extensionScripts.createLoader();
      } finally {
        isInternalBundleOp = false;
      }
      if (loaderResponse === ScriptsController.LOADER_BUNDLE_CREATED) {
        logger.logInfo('Script loader bundle file re-created!');
      } else {
        logger.logWarning(
          'Failed to re-create the script loader bundle file!'
        );
      }
    } else {
      // Keep tree view empty and scripts watcher disabled until extraction is done
      isScriptsExtracted = false;
      await extensionScriptsWatcher.dispose();
      context.setExtractedScripts(false);
      context.setAllFoldersCollapsed(false);

      await extensionUI.update({
        treeRoot: undefined,
        statusBarOptions: {
          projectFolder: folder.curProjectFolder.projectFolderName,
        },
      });

      if (scriptsResponse === ScriptsController.SCRIPTS_NOT_EXTRACTED) {
        logger.logWarning(
          'Some valid scripts were detected inside the bundle scripts file!'
        );
        logger.logWarning(
          'If this is the first time opening this project you should now extract script files!'
        );
        logger.logWarning(
          'If you have extracted all scripts previously, make sure not to add new scripts to the bundle file, otherwise this extension will refuse to fully work to avoid data loss'
        );
        logger.logWarning(
          'If the script loader was overwritten, you will not be able to load external scripts until you extract all scripts again!'
        );
        vscode.window.showInformationMessage(strings.SCRIPTS_NOT_EXTRACTED);
      } else {
        logger.logWarning(
          `The bundle scripts file check reported an unknown code: ${scriptsResponse}`
        );
      }
    }

    // Update UI visibility
    extensionUI.show();
  } catch (error) {
    // Invalid folder
    logger.logErrorUnknown(error);
    vscode.window.showErrorMessage(strings.SET_PROJECT_FAIL);

    // Updates extension context
    isScriptsExtracted = false;
    clearBundleWatcherDebounce();
    await extensionBundleWatcher.dispose();
    await extensionScriptsWatcher.dispose();
    context.setOpenedProjectFolder(false);
    context.setExtractedScripts(false);
    context.setAllFoldersCollapsed(false);

    // Resets all UI elements
    extensionUI.reset();

    // Activate the status bar only if valid folders detected
    if (fetchWorkspaceFolders().length > 0) {
      extensionUI.control({ changeProjectFolder: true });
    }
  }
}

/**
 * Opens the working RPG Maker project folder.
 * @returns A promise
 */
export async function openProjectFolder() {
  let folderPath = extensionConfig.projectFolderPath;
  if (folderPath) {
    try {
      let folderProcess = await openFolder(folderPath.fsPath);
      folderProcess.unref();
    } catch (error) {
      logger.logErrorUnknown(error);
    }
  } else {
    logger.logError(
      `Cannot open project folder, the project folder: "${folderPath}" is invalid!`
    );
  }
}

/**
 * Extracts all scripts from the bundled file into the script folder.
 * @returns A promise
 */
export async function extractScripts() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    // Extracts all scripts
    let extractionResponse = await extensionScripts.extractScripts();

    // Evaluate extraction
    if (extractionResponse === ScriptsController.SCRIPTS_EXTRACTED) {
      logger.logInfo('Scripts extracted successfully!');

      // Overwrites the bundle file with the loader script
      isInternalBundleOp = true;
      try {
        await extensionScripts.createLoader();
      } finally {
        isInternalBundleOp = false;
      }

      // Restore collapsed folders, start scripts watcher, and populate tree view
      restoreCollapsedFolders();
      await extensionScriptsWatcher.update(
        new vscode.RelativePattern(extensionConfig.determineScriptsPath()!, '**')
      );
      await extensionUI.update({
        treeRoot: extensionScripts.root,
        statusBarOptions: {
          projectFolder: extensionConfig.getInfo()!.projectFolderName,
        },
      });

      // Updates extension context.
      isScriptsExtracted = true;
      context.setExtractedScripts(true);

      // Refresh editor view
      await refresh();
    } else if (extractionResponse === ScriptsController.SCRIPTS_NOT_EXTRACTED) {
      logger.logInfo(
        "Extraction not needed, there aren't scripts left in the bundle file!"
      );
    } else {
      isScriptsExtracted = false;
      context.setExtractedScripts(false);
      logger.logWarning(
        `Extraction returned an unknown code: ${extractionResponse}`
      );
      logger.logWarning(`Stopping to avoid possible data loss.`);
      showBasicErrorMessage();
    }
  } catch (error: unknown) {
    isScriptsExtracted = false;
    context.setExtractedScripts(false);
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Imports all scripts from a bundle file
 */
export async function importScripts() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    // Gets the project folder
    const projectFolder = extensionConfig.projectFolderPath;

    // Gets the target bundle file
    const target = await vscode.window.showOpenDialog({
      defaultUri: projectFolder,
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
    });

    // Checks bundle file validness
    if (!target) {
      logger.logError(
        `You must select a valid bundle file to import the scripts!`
      );
      return;
    }

    // Prepare operation
    let bundleFile = target[0];

    // Import scripts
    let importResponse = await extensionScripts.importScripts(bundleFile);
    if (importResponse === ScriptsController.SCRIPTS_IMPORTED) {
      // Refresh editor view
      logger.logInfo('All scripts were imported successfully!');
      await refresh();
    } else {
      logger.logError('Import operation returned an unknown code!');
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Opens the load order file within the current scripts folder path.
 * @returns A promise
 */
export async function openLoadOrderFile() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    let loadOrderFile = extensionScripts.loadOrderFilePath;
    if (loadOrderFile) {
      vscode.commands.executeCommand('vscode.open', loadOrderFile);
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Asynchronously creates the bundle script loader file for RPG Maker engine
 * @returns A promise
 */
export async function createScriptLoader() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    let extractedResponse = await extensionScripts.checkScripts();
    if (extractedResponse === ScriptsController.SCRIPTS_NOT_EXTRACTED) {
      logger.logError(
        'Cannot create script loader because RPG Maker bundle file still has valid scripts inside of it!'
      );
      logger.logError(
        'You should make sure to extract the scripts to avoid data loss before doing this'
      );
      vscode.window.showErrorMessage(strings.SCRIPT_LOADER_ERROR);
      return;
    }

    // Overwrite bundle file with the script loader
    isInternalBundleOp = true;
    let loaderResponse: number;
    try {
      loaderResponse = await extensionScripts.createLoader();
    } finally {
      isInternalBundleOp = false;
    }
    if (loaderResponse === ScriptsController.LOADER_BUNDLE_CREATED) {
      logger.logInfo('Script loader bundle file created successfully!');
      vscode.window.showInformationMessage(strings.SCRIPT_LOADER_SUCCESS);
    } else {
      logger.logWarning(
        `Script loader bundle file creation reported an unknown code!`
      );
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Creates a backup bundle file from all extracted scripts available.
 *
 * This function includes all editor sections, whether they are enabled or not.
 *
 * The backup file order will be the same as the current tree order.
 * @returns A promise
 */
export async function createBackUpBundleFile() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    // Gets the backup file path
    const backUpFilePath = extensionConfig.processBackupFilePath(
      Configuration.BACKUP_SCRIPTS_FILE_NAME
    );

    // Checks whether the path was determined or not
    if (!backUpFilePath) {
      logger.logError(
        `The backup could not be created because it was impossible to determine the backup path!`
      );
      showBasicErrorMessage();
      return;
    }

    // Create backup
    const sections = extensionScripts.root.nestedChildren();
    const response = await extensionScripts.createBundle(
      sections,
      backUpFilePath
    );

    // Process backup returned code
    if (response === ScriptsController.BUNDLE_CREATED) {
      logger.logInfo(
        `The backup bundle file was created successfully at: "${backUpFilePath.fsPath}"`
      );

      vscode.window.showInformationMessage(strings.BUNDLE_BACKUP_SUCCESS);
    } else {
      logger.logError(`Backup file creation reported an unknown code!`);
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Creates a back up of the current load order file.
 *
 * @returns A promise
 */
export async function createBackUpLoadOrder() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    // Gets the backup file path
    const backUpFilePath = extensionConfig.processLoadOrderBackupFilePath(
      Configuration.BACKUP_LOAD_ORDER_FILE_NAME
    );

    // Checks whether the path was determined or not
    if (!backUpFilePath) {
      logger.logError(
        `The backup could not be created because it was impossible to determine the backup path!`
      );
      showBasicErrorMessage();
      return;
    }

    logger.logInfo('Backing up current load order...');
    extensionScripts.createLoadOrderBackUp(backUpFilePath);
    vscode.window.showInformationMessage(strings.LOAD_ORDER_BACKUP_SUCCESS);
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Creates a RPG Maker bundle file including only the current enabled editor sections.
 *
 * This function should be used to create the bundle file for distribution.
 *
 * The bundle file entries are created with the same order as the tree order.
 * @returns A promise
 */
export async function createBundleFile() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    // Gets the project folder
    const projectFolder = extensionConfig.projectFolderPath;

    // Gets destination folder
    let destination = await vscode.window.showSaveDialog({
      defaultUri: projectFolder,
    });

    // Checks destination validness (user may have cancelled operation no need for an Error)
    if (!destination) {
      logger.logError(`You must select a valid path to save the bundle file!`);
      return;
    }
    // Processes the path to append the proper extension
    const bundleFilePath = extensionConfig.processExtension(destination);

    // Create bundle file
    const loadedSections = extensionScripts.root.filterChildren(
      (section) => section.isLoaded(),
      true
    );

    let response = await extensionScripts.createBundle(
      loadedSections,
      bundleFilePath
    );

    if (response === ScriptsController.BUNDLE_CREATED) {
      logger.logInfo(
        `Bundle file created successfully at: "${bundleFilePath.fsPath}"`
      );

      vscode.window.showInformationMessage(strings.BUNDLE_CREATE_SUCCESS);
    } else {
      logger.logError(`Bundle file creation reported an unknown code!`);
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Creates a bundle file or standalone Ruby script with the active selected
 * tree items (expanding selected folders in tree load order).
 * @param section Optional section passed by a VS Code context-menu invocation.
 * @returns A promise
 */
export async function createSelectedBundleFile(section?: EditorSectionBase) {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    // Gets the selected tree items from the tree view (or right-clicked section)
    const rawSelection = resolveTargetSections(section);
    if (rawSelection.length === 0) {
      vscode.window.showErrorMessage(strings.BUNDLE_CREATE_SELECTED_INVALID);
      return;
    }

    const expandedSections = expandSelectedSections(rawSelection);
    const suggestedName =
      rawSelection.length === 1
        ? path.parse(rawSelection[0].resourceUri.fsPath).name
        : undefined;

    await exportSectionsInteractive(expandedSections, {
      suggestedRubyName: suggestedName,
    });
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Creates an obfuscated single-script bundle file from enabled scripts
 * at a user-selected destination path, after choosing the obfuscation mode
 * and confirming the warning dialog.
 * @returns A promise
 */
export async function createObfuscatedBundleFile() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    // Let the user choose the obfuscation mode
    const modePick = await vscode.window.showQuickPick(
      [
        {
          label: strings.BUNDLE_CREATE_OBFUSCATED_OPT_MERGE,
          description: strings.BUNDLE_CREATE_OBFUSCATED_OPT_MERGE_DESC,
          mode: CompileObfuscation.MERGE,
        },
        {
          label: strings.BUNDLE_CREATE_OBFUSCATED_OPT_ENCODED,
          description: strings.BUNDLE_CREATE_OBFUSCATED_OPT_ENCODED_DESC,
          mode: CompileObfuscation.ENCODED,
        },
        {
          label: strings.BUNDLE_CREATE_OBFUSCATED_OPT_CUSTOM,
          description: strings.BUNDLE_CREATE_OBFUSCATED_OPT_CUSTOM_DESC,
          mode: CompileObfuscation.CUSTOM,
        },
      ],
      {
        placeHolder: strings.BUNDLE_CREATE_OBFUSCATED_PLACEHOLDER,
        canPickMany: false,
      }
    );
    if (!modePick) {
      return;
    }

    // Resolve custom command (use setting if configured, otherwise prompt via InputBox)
    let customCommand: string[] | undefined = undefined;
    if (modePick.mode === CompileObfuscation.CUSTOM) {
      const configured = extensionConfig.configCompileObfuscationCommand();
      if (configured.length > 0) {
        customCommand = configured;
      } else {
        const rawCommand = await vscode.window.showInputBox({
          prompt: strings.BUNDLE_CREATE_OBFUSCATED_CUSTOM_PROMPT,
          placeHolder: strings.BUNDLE_CREATE_OBFUSCATED_CUSTOM_PLACEHOLDER,
        });
        if (!rawCommand || rawCommand.trim().length === 0) {
          return;
        }
        customCommand = parseCommandTokens(rawCommand);
      }
    }

    // Ask the user to confirm since obfuscation removes reconstructible tree structure
    const confirmation = await vscode.window.showWarningMessage(
      strings.BUNDLE_CREATE_OBFUSCATED_WARNING,
      { modal: true },
      strings.BUNDLE_CREATE_OBFUSCATED_CONFIRM
    );
    if (confirmation !== strings.BUNDLE_CREATE_OBFUSCATED_CONFIRM) {
      return;
    }

    // Gets the project folder
    const projectFolder = extensionConfig.projectFolderPath;

    // Gets destination file path
    const destination = await vscode.window.showSaveDialog({
      defaultUri: projectFolder,
    });

    // User cancelled save dialog
    if (!destination) {
      logger.logInfo('Obfuscated bundle creation cancelled by the user.');
      return;
    }

    // Processes the path to append the proper extension
    const bundleFilePath = extensionConfig.processExtension(destination);

    // Collect enabled sections in tree order and create obfuscated bundle
    const loadedSections = extensionScripts.root.filterChildren(
      (section) => section.isLoaded(),
      true
    );

    const runBundleCreation = (token?: vscode.CancellationToken) =>
      extensionScripts.createBundle(loadedSections, bundleFilePath, {
        obfuscation: modePick.mode,
        customCommand,
        cancellationToken: token,
      });

    const response =
      modePick.mode === CompileObfuscation.CUSTOM
        ? await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: strings.BUNDLE_OBFUSCATION_PROGRESS,
              cancellable: true,
            },
            (_progress, token) => runBundleCreation(token)
          )
        : await runBundleCreation();

    if (response === ScriptsController.BUNDLE_CREATED) {
      logger.logInfo(
        `Obfuscated bundle file (${modePick.mode}) created successfully at: "${bundleFilePath.fsPath}"`
      );
      vscode.window.showInformationMessage(
        strings.BUNDLE_CREATE_OBFUSCATED_SUCCESS
      );
    } else {
      logger.logError(
        `Obfuscated bundle file creation reported an unknown code!`
      );
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Automatically creates a compiled bundle file from enabled tree items
 * @returns A promise
 */
export async function compileBundleFile() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    logger.logInfo('Compiling scripts...');

    // Creates destination path
    const destination = extensionConfig.determineScriptsCompilePath();

    // Checks destination validness
    if (!destination) {
      logger.logError(
        `It was impossible to determine the compilation destination path!`
      );
      return;
    }

    // Create bundle file using the configured obfuscation mode
    const obfuscation = extensionConfig.determineCompileObfuscation();
    const customCommand =
      obfuscation === CompileObfuscation.CUSTOM
        ? extensionConfig.configCompileObfuscationCommand()
        : undefined;
    const loadedSections = extensionScripts.root.filterChildren(
      (section) => section.isLoaded(),
      true
    );

    const runCompile = (token?: vscode.CancellationToken) =>
      extensionScripts.createBundle(loadedSections, destination, {
        obfuscation,
        customCommand,
        cancellationToken: token,
      });

    const response =
      obfuscation === CompileObfuscation.CUSTOM
        ? await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: strings.BUNDLE_OBFUSCATION_PROGRESS,
              cancellable: true,
            },
            (_progress, token) => runCompile(token)
          )
        : await runCompile();

    if (response === ScriptsController.BUNDLE_CREATED) {
      logger.logInfo(
        `Bundle file compiled successfully (obfuscation: ${obfuscation}) at: "${destination.fsPath}"`
      );
      vscode.window.showInformationMessage(strings.COMPILE_SCRIPT_SUCCESS);
    } else {
      logger.logError(`Bundle file compilation reported an unknown code!`);
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Returns active controller instances for the inline RGSS Debug Adapter.
 */
export function getDebugContext(): DebugSessionContext {
  return {
    config: extensionConfig,
    gameplay: extensionGameplay,
    scripts: extensionScripts,
  };
}

/**
 * Starts an RGSS debug session for the active project folder.
 */
export async function debugGame() {
  try {
    if (!extensionConfig.isValid() || !extensionConfig.projectFolderPath) {
      return;
    }

    const folder = vscode.workspace.getWorkspaceFolder(
      extensionConfig.projectFolderPath
    );
    await vscode.debug.startDebugging(folder, {
      type: RGSS_DEBUG_TYPE,
      request: 'launch',
      name: 'Debug Game',
      stopOnEntry: false,
    });
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Runs the game executable if the there is an active project folder set
 * @returns A promise
 */
export async function runGame() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    const sessionId = await extensionGameplay.runGame();
    if (sessionId === undefined) {
      vscode.window.showWarningMessage(strings.RUN_GAME_ALREADY_RUNNING);
      return;
    }
    logger.logInfo(
      `Game executable launched successfully (Session ID: ${sessionId})`
    );
  } catch (error) {
    if (error instanceof GameLaunchConfigError) {
      logger.logWarning(error.message);
      vscode.window
        .showErrorMessage(error.message, strings.OPEN_SETTINGS)
        .then((selection) => {
          if (selection === strings.OPEN_SETTINGS) {
            vscode.commands.executeCommand(
              'workbench.action.openSettings',
              'rgssScriptEditor.gameplay'
            );
          }
        });
      return;
    }
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Asynchronously process the exception got from the last game session.
 * @returns A promise.
 */
export async function processGameException() {
  try {
    logger.logInfo('Processing game exception...');
    let exception = extensionGameplay.lastException;

    // Check exception existence
    if (!exception) {
      logger.logInfo('No exception was reported in the last game session!');
      vscode.window.showInformationMessage(
        vscode.l10n.t(strings.PROCESS_EXCEPTION_NO_REPORT)
      );
      return;
    }

    // Ask the user to whether process the exception or not
    let option: string | undefined = '';
    if (extensionConfig.configGameErrorAutoProcess()) {
      option = strings.PROCESS_EXCEPTION_OPT_PEEK;
    } else {
      option = await vscode.window.showWarningMessage(
        strings.PROCESS_EXCEPTION_WARNING,
        strings.PROCESS_EXCEPTION_OPT_PEEK,
        strings.CLOSE
      );
    }

    // Checks option peek validness
    if (option !== strings.PROCESS_EXCEPTION_OPT_PEEK) {
      return;
    }

    // Shows the exception in a new text document besides the main editor if allowed.
    if (extensionConfig.configGameErrorShowEditor()) {
      let doc = await vscode.workspace.openTextDocument({
        language: 'markdown',
        content: exception.markdown(),
      });
      await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside, true);
    }

    // Checks if exception has a valid backtrace to show
    if (!exception.hasBacktrace()) {
      logger.logWarning(
        'Game exception does not have a valid backtrace (empty backtrace array)'
      );
      return;
    }

    // Opens the peek menu to backtrace.
    await vscode.commands.executeCommand(
      'editor.action.peekLocations',
      vscode.Uri.file(exception.backtrace[0].file),
      new vscode.Position(exception.backtrace[0].line - 1, 0),
      exception.backtrace.map((info) => {
        return new vscode.Location(
          vscode.Uri.file(info.file),
          new vscode.Position(info.line - 1, 0)
        );
      }),
      'gotoAndPeek'
    );
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Creates a new editor section in the specified section.
 * @param section Editor section
 * @returns A promise
 */
export async function sectionCreate(section?: EditorSectionBase) {
  try {
    // Checks if user is creating a section from the view more actions submenu
    // if creating from the submenu, section is like '{ preserveFocus: false }'
    let sectionTemp = section
      ? 'preserveFocus' in section
        ? extensionScripts.root
        : section
      : section;
    // Determines the appropiate target
    let selected = extensionUI.getTreeSelection();
    let target = sectionTemp ? sectionTemp : selected ? selected[0] : undefined;

    // Check target validness
    if (!target) {
      return;
    }

    // Prepare creation input
    let type: EditorSectionType | undefined = undefined;
    let name: string | undefined = undefined;

    // Determine section type
    let typeOption = await vscode.window.showQuickPick(
      [
        strings.CREATE_TYPE_OPT_SCRIPT,
        strings.CREATE_TYPE_OPT_FOLDER,
        strings.CREATE_TYPE_OPT_SEPARATOR,
      ],
      {
        title: vscode.l10n.t(strings.CREATE_TYPE_TITLE, target.toString()),
        placeHolder: strings.CREATE_TYPE_PLACEHOLDER,
        canPickMany: false,
      }
    );

    // Evaluates new section type
    switch (typeOption) {
      case strings.CREATE_TYPE_OPT_SEPARATOR: {
        type = EditorSectionType.Separator;
        name = '*separator*';
        break;
      }
      case strings.CREATE_TYPE_OPT_FOLDER: {
        type = EditorSectionType.Folder;
        break;
      }
      case strings.CREATE_TYPE_OPT_SCRIPT: {
        type = EditorSectionType.Script;
        break;
      }
      default: {
        type = undefined;
        break;
      }
    }

    // Determine section name (if not set automatically)
    if (type && !name) {
      name = await vscode.window.showInputBox({
        title: vscode.l10n.t(strings.CREATE_NAME_TITLE, target.toString()),
        placeHolder: strings.CREATE_NAME_PLACEHOLDER,
        validateInput(value) {
          let info = extensionScripts.determineSectionInfo(type, value, target);
          return validateUserInput(info.parent, info.uri, value);
        },
      });
    }

    // Check user input validness
    if (!name || !type) {
      return;
    }

    // Create new section (inherits parent folder load state)
    let info = extensionScripts.determineSectionInfo(type, name, target);
    if (info) {
      logger.logInfo(`Creating section: "${info.uri.fsPath}"`);
      extensionScripts.sectionCreate(info);
      await refresh();
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Deletes the given editor section or all editor sections selected in the editor.
 *
 * Before deletion is done, this function asks the user for confirmation.
 * @param section Editor section
 * @returns A promise
 */
export async function sectionDelete(section?: EditorSectionBase) {
  try {
    const items = resolveTargetSections(section);
    if (items.length === 0) {
      return;
    }

    let option = await vscode.window.showQuickPick(
      [strings.DELETE_OPT_DELETE, strings.DELETE_OPT_CANCEL],
      {
        title: vscode.l10n.t(strings.DELETE_TITLE, items.toString()),
        placeHolder: strings.DELETE_PLACEHOLDER,
        canPickMany: false,
      }
    );

    // Checks if user confirmed deletion
    if (option !== strings.DELETE_OPT_DELETE) {
      return;
    }

    // Delete selected sections
    for (let item of items) {
      logger.logInfo(`Deleting section: "${item.resourceUri.fsPath}"`);
      extensionScripts.sectionDelete(item);
    }
    await refresh();
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Ask the user for a new name and renames the given editor section to the new name.
 * @param section Editor section
 * @returns A promise
 */
export async function sectionRename(section?: EditorSectionBase) {
  try {
    let selected = extensionUI.getTreeSelection();
    let item = section ? section : selected ? selected[0] : undefined;

    // Check item validness
    if (!item || item.isType(EditorSectionType.Separator)) {
      return;
    }

    // Determine section name
    let name = await vscode.window.showInputBox({
      title: vscode.l10n.t(strings.RENAME_TITLE, item.toString()),
      placeHolder: strings.RENAME_PLACEHOLDER,
      value: item.label?.toString(),
      validateInput(value) {
        let uri = extensionScripts.determineSectionUri(
          item.parent!.resourceUri,
          item.type,
          value
        );
        return validateUserInput(item.parent!, uri, value);
      },
    });

    // Checks name input validness
    if (!name) {
      return;
    }

    // Rename section
    let uri = extensionScripts.determineSectionUri(
      item.getDirectory(),
      item.type,
      name
    );

    logger.logInfo(`Renaming section: "${item}" to: "${uri.fsPath}"`);
    extensionScripts.sectionRename(item, uri);
    await refresh({ treeItem: item });
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Processes a drag and drop move operation on the tree.
 *
 * All sections in ``source`` will be moved into the ``target`` section.
 * @param source List of sections (drag)
 * @param target Target section (drop)
 */
export async function sectionMove(
  source?: EditorSectionBase[],
  target?: EditorSectionBase
) {
  try {
    // Checks validness
    if (!source || !target) {
      return;
    }

    // Perform move operation
    if (extensionScripts.sectionMove(source, target)) {
      logger.logInfo(`Moved: "${source}" to: "${target}"`);
      await refresh();
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Cuts the given editor section or all editor sections selected on the tree view to the clipboard.
 *
 * @param section Section
 * @returns A promise
 */
export async function sectionCut(section?: EditorSectionBase) {
  try {
    const items = resolveTargetSections(section);

    // Checks validness
    if (items.length === 0) {
      return;
    }

    // Perform the cut operation
    logger.logInfo(`Cutting: "${items}"`);
    extensionScripts.sectionCut(items);
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Copies the given editor section or all editor sections selected on the tree view to the clipboard.
 *
 * @param section Section
 * @returns A promise
 */
export async function sectionCopy(section?: EditorSectionBase) {
  try {
    const items = resolveTargetSections(section);

    // Checks validness
    if (items.length === 0) {
      return;
    }

    // Perform the copy operation
    logger.logInfo(`Copying: "${items}"`);
    extensionScripts.sectionCopy(items);
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Pastes all sections in the clipboard on the given target
 * @param section Target section
 * @returns A promise
 */
export async function sectionPaste(section?: EditorSectionBase) {
  try {
    // Determines the appropiate target
    let selected = extensionUI.getTreeSelection();
    let target = section ? section : selected ? selected.at(-1) : undefined;

    // Checks validness
    if (!target) {
      return;
    }

    logger.logInfo(`Paste target: "${target}"`);
    if (extensionScripts.sectionPaste(target)) {
      await refresh();
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Toggles the load status (checkbox) of the given element or elements.
 *
 * If a {@link ToggleLoadMatrix} is given, it must be an array with the section
 * instance along with the checkbox status.
 *
 * If a single element is given, it will check the current tree selection and toggle
 * the checkbox of the given element or the list of selected elements accordingly.
 * @param section Editor section
 * @returns A promise
 */
export async function sectionToggleLoad(
  section?: EditorSectionBase | ToggleLoadMatrix
) {
  try {
    let toggleMatrix: ToggleLoadMatrix = [];

    // Handles arguments
    if (section instanceof Array) {
      toggleMatrix = section;
    } else {
      const items = resolveTargetSections(section);
      for (const item of items) {
        toggleMatrix.push([item, !item.isLoaded()]);
      }
    }

    // Toggle load status and refresh if valid matrix
    if (toggleMatrix.length > 0) {
      for (let matrix of toggleMatrix) {
        const item = matrix[0];
        const load = matrix[1];
        logger.logInfo(`Section: "${item}" load status set to: ${load}`);
        extensionScripts.sectionAlternateLoad(item, load);
      }
      await refresh();
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Reloads the scripts tree from disk (re-reading load_order.txt and scanning for
 * added/removed files) while preserving collapsed folder state.
 */
export async function refreshTree() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    logger.logInfo('Refreshing scripts tree from disk...');
    const collapsed = extensionScripts.getCollapsedFolders();
    extensionScripts.reload();
    extensionScripts.applyCollapsedFolders(collapsed);
    await saveCollapsedFolders();
    await refresh({ noLoadOrderRefresh: true });
    logger.logInfo('Scripts tree refreshed successfully.');
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Collapses all folders in the script tree and persists the updated state.
 */
export async function collapseAllTree() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    const updated = extensionScripts.setAllFoldersCollapsibleState(
      EditorSectionBase.Collapsible.Collapsed
    );
    if (updated === 0) {
      return;
    }

    extensionUI.refreshCollapseState();
    await saveCollapsedFolders();
    updateAllFoldersCollapsedContext();
    logger.logInfo(`Collapsed all folders (${updated}).`);
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Expands all folders in the script tree and persists the updated state.
 */
export async function expandAllTree() {
  try {
    if (!extensionConfig.isValid()) {
      return;
    }

    const updated = extensionScripts.setAllFoldersCollapsibleState(
      EditorSectionBase.Collapsible.Expanded
    );
    if (updated === 0) {
      return;
    }

    extensionUI.refreshCollapseState();
    await saveCollapsedFolders();
    updateAllFoldersCollapsedContext();
    logger.logInfo(`Expanded all folders (${updated}).`);
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Toggles or sets the collapsible status of the given editor section.
 *
 * It is assumed that the given editor section is collapsible.
 * @param section Editor section
 * @param state Optional explicit target collapsible state.
 * @returns A promise
 */
export async function sectionToggleCollapse(
  section?: EditorSectionBase,
  state?: vscode.TreeItemCollapsibleState
) {
  try {
    if (!section) {
      return;
    }

    // Use explicit target state when provided by expand/collapse events, otherwise toggle
    const collapsibleState =
      state ??
      (section.isCollapsed()
        ? EditorSectionBase.Collapsible.Expanded
        : EditorSectionBase.Collapsible.Collapsed);

    // Alternates the collapse state and persists it in workspace state
    extensionScripts.sectionAlternateCollapse(section, collapsibleState);
    await saveCollapsedFolders();
    updateAllFoldersCollapsedContext();

    logger.logInfo(
      `Section: "${section}" collapsible state set to: ${collapsibleState}`
    );
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Copies the absolute path of the given editor section or all editor sections selected on the tree view to the clipboard.
 *
 * If several sections are selected, it will every path.
 *
 * @param section Section
 * @returns A promise
 */
export async function sectionCopyAbsolutePath(section?: EditorSectionBase) {
  try {
    const items = resolveTargetSections(section);

    // Checks validness
    if (items.length === 0) {
      return;
    }
    logger.logInfo(`Copying absolute path from: "${items}"`);

    // Perform the copy operation
    let contents = items.map((item) => {
      return item.resourceUri.fsPath;
    });

    // Copies the contents in the clipboard
    vscode.env.clipboard.writeText(
      contents.join(extensionConfig.determineFileEOL())
    );
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Copies the relative path from the root folder of the given editor section or all editor sections selected on the tree view to the clipboard.
 *
 * If several sections are selected, it will every path.
 *
 * @param section Section
 * @returns A promise
 */
export async function sectionCopyRelativePath(section?: EditorSectionBase) {
  try {
    const items = resolveTargetSections(section);

    // Checks validness
    if (items.length === 0) {
      return;
    }
    logger.logInfo(`Copying relative path from: "${items}"`);

    // Perform the copy operation
    let contents = items.map((item) => {
      return extensionScripts.root.relative(item.resourceUri);
    });

    // Copies the contents in the clipboard
    vscode.env.clipboard.writeText(
      contents.join(extensionConfig.determineFileEOL())
    );
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Reveals the given editor section file system entry on the VSCode built-in file explorer.
 * @param section Editor section
 * @returns A promise
 */
export async function revealInVSCodeExplorer(section?: EditorSectionBase) {
  let selected = extensionUI.getTreeSelection();
  let item = section ? section : selected ? selected[0] : undefined;

  // Check item validness
  if (!item) {
    return;
  }

  // Reveal file based on type
  switch (item.type) {
    case EditorSectionType.Script:
    case EditorSectionType.Folder: {
      await vscode.commands.executeCommand(
        'revealInExplorer',
        item.resourceUri
      );
      break;
    }
  }
}

/**
 * Reveals the given editor section file system entry on the OS file explorer
 * @param section Editor section
 * @returns A promise
 */
export async function revealInFileExplorer(section?: EditorSectionBase) {
  try {
    let selected = extensionUI.getTreeSelection();
    let item = section ? section : selected ? selected[0] : undefined;

    // Check item validness
    if (!item) {
      return;
    }

    // Reveal file based on type
    switch (item.type) {
      case EditorSectionType.Script:
      case EditorSectionType.Folder: {
        let folder = await openFolder(item.getDirectory().fsPath);
        folder.unref();
        break;
      }
    }
  } catch (error) {
    logger.logErrorUnknown(error);
    showBasicErrorMessage();
  }
}

/**
 * Chooses the current editor mode.
 *
 * Allows the editor to behave different for drag and drop operations.
 */
export async function chooseEditorMode() {
  // Show drop mode selector
  let curMode = extensionScripts.getEditorModeString();
  let value = await vscode.window.showQuickPick(
    [strings.EDITOR_MODE_MERGE, strings.EDITOR_MODE_MOVE],
    {
      title: vscode.l10n.t(strings.CHOOSE_EDITOR_MODE_TITLE, curMode),
      placeHolder: strings.CHOOSE_EDITOR_MODE_PLACEHOLDER,
      canPickMany: false,
    }
  );

  // Checks input editor mode validness
  if (!value) {
    return;
  }

  // Updates the editor mode
  if (value === strings.EDITOR_MODE_MERGE) {
    extensionScripts.setEditorMode(ControllerEditorMode.MERGE);
  } else if (value === strings.EDITOR_MODE_MOVE) {
    extensionScripts.setEditorMode(ControllerEditorMode.MOVE);
  }
}

/**
 * Updates the selected script section on the tree view to match the file opened in the given text editor.
 *
 * Extension auto-reveal functionality must be enabled.
 * @param editor Text editor instance.
 * @returns A promise.
 */
export async function updateTextEditor(editor?: vscode.TextEditor) {
  try {
    if (editor && extensionConfig.configAutoReveal()) {
      await extensionUI.revealInTreeView(editor.document.uri, {
        select: true,
        expand: true,
      });
    }
  } catch (error) {
    // Ignore normal VS Code RPC cancellation when switching editors or shutting down
    if (
      error instanceof Error &&
      (error.name === 'Canceled' || error.message === 'Canceled')
    ) {
      return;
    }
    logger.logErrorUnknown(error);
  }
}

/**
 * Disposes the extension upon deactivation.
 */
export async function dispose() {
  clearBundleWatcherDebounce();
  const disposables = [
    () => extensionGameplay.dispose(),
    () => extensionUI.dispose(),
    () => extensionScriptsWatcher.dispose(),
    () => extensionGameWatcher.dispose(),
    () => extensionBundleWatcher.dispose(),
    () => logger.dispose(),
  ];

  for (const disposeFn of disposables) {
    try {
      await disposeFn();
    } catch {
      // Ignore shutdown cancellation/disposal errors so all remaining resources are still cleaned up
    }
  }
}

/**
 * Processes a configuration change event.
 *
 * It will execute a callback if an important configuration value is changed
 * @param event Config change event
 */
export async function onDidChangeConfiguration(
  event: vscode.ConfigurationChangeEvent
) {
  if (event.affectsConfiguration('rgssScriptEditor.external.scriptsFolder')) {
    // Restarts extension if the scripts folder path is changed
    await restart();
  } else if (
    extensionConfig.isValid() &&
    (event.affectsConfiguration('rgssScriptEditor.external.gameLogFileFolder') ||
      event.affectsConfiguration('rgssScriptEditor.external.preloadFolder') ||
      event.affectsConfiguration('rgssScriptEditor.gameplay.gameLoaderLogging'))
  ) {
    // Re-creates the script loader only when an RPG Maker project is active
    await createScriptLoader();
  }
}

/**
 * Processes a script file system watcher creation event.
 * @param uri Entry uri
 */
async function watcherScriptOnDidCreate(uri: vscode.Uri) {
  try {
    // Check if it is root path
    if (extensionScripts.root.isPath(uri)) {
      return;
    }

    // Determine entry type
    logger.logInfo(`(Watcher) Entry created: "${uri.fsPath}"`);
    let type = extensionScripts.determineSectionType({
      sectionPath: uri.fsPath,
      isReal: true,
    });

    // Checks type validness
    if (!type) {
      logger.logInfo(
        `(Watcher) Cannot determine the type of the new entry (not supported section type)`
      );
      return;
    }

    // Checks if section exists already
    if (extensionScripts.sectionFind(uri)) {
      logger.logInfo(`(Watcher) A section already exists for: ${uri.fsPath}`);
      return;
    }

    // Create new section (inherits parent folder load state)
    logger.logInfo(`(Watcher) Creating section: "${uri.fsPath}"`);
    extensionScripts.sectionCreate({
      parent: extensionScripts.root,
      type: type,
      uri: uri,
    });
    await refresh();
  } catch (error) {
    logger.logErrorUnknown(error);
  }
}

/**
 * Processes a script file system watcher deletion event.
 * @param uri Entry uri
 */
async function watcherScriptOnDidDelete(uri: vscode.Uri) {
  try {
    logger.logInfo(`(Watcher) Entry deleted: "${uri.fsPath}"`);

    // Find child instance that matches the deleted path.
    let child = extensionScripts.root.findChild((value) => {
      return value.isPath(uri);
    }, true);

    // Delete child if found.
    if (child) {
      logger.logInfo(
        `(Watcher) Deleting section: "${child.resourceUri.fsPath}"`
      );
      extensionScripts.sectionDelete(child);
      await refresh();
    }
  } catch (error) {
    logger.logErrorUnknown(error);
  }
}

/**
 * Processes a game output file system watcher creation event.
 * @param uri Entry uri
 */
async function watcherGameOutputOnDidCreate(uri: vscode.Uri) {
  try {
    await extensionGameplay.createException(uri.fsPath);
  } catch (error) {
    logger.logErrorUnknown(error);
  }
}

/**
 * Clears any pending bundle watcher debounce timer.
 */
function clearBundleWatcherDebounce() {
  if (bundleWatcherDebounceTimer) {
    clearTimeout(bundleWatcherDebounceTimer);
    bundleWatcherDebounceTimer = undefined;
  }
}

/**
 * Schedules a debounced integrity check after the RPG Maker scripts bundle
 * file is modified or re-created on disk.
 * @param uri Bundle file URI.
 */
function scheduleBundleIntegrityCheck(uri: vscode.Uri) {
  if (isInternalBundleOp || !isScriptsExtracted || !extensionConfig.isValid()) {
    return;
  }
  clearBundleWatcherDebounce();
  bundleWatcherDebounceTimer = setTimeout(() => {
    bundleWatcherDebounceTimer = undefined;
    void watcherBundleOnDidChange(uri);
  }, BUNDLE_WATCHER_DEBOUNCE_MS);
}

/**
 * Checks whether an externally modified scripts bundle file now contains
 * unextracted scripts. If so, releases the scripts watcher and resets the
 * editor view to the "Extract Scripts" state to prevent data loss.
 * @param uri Modified bundle file URI.
 */
async function watcherBundleOnDidChange(uri: vscode.Uri) {
  try {
    if (
      isInternalBundleOp ||
      !isScriptsExtracted ||
      !extensionConfig.isValid()
    ) {
      return;
    }

    let scriptsResponse: number | undefined;
    for (let attempt = 0; attempt < BUNDLE_CHECK_MAX_RETRIES; attempt++) {
      try {
        scriptsResponse = await extensionScripts.checkScripts();
        break;
      } catch (readError) {
        if (attempt === BUNDLE_CHECK_MAX_RETRIES - 1) {
          logger.logWarning(
            `Failed to check modified bundle file "${uri.fsPath}": ${readError}`
          );
          return;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, BUNDLE_CHECK_RETRY_DELAY_MS)
        );
      }
    }

    if (
      scriptsResponse !== ScriptsController.SCRIPTS_NOT_EXTRACTED ||
      !isScriptsExtracted ||
      !extensionConfig.isValid()
    ) {
      return;
    }

    logger.logWarning(
      `Detected external modification with valid scripts in "${uri.fsPath}"!`
    );
    logger.logWarning(
      'Resetting RGSS Script Editor tree view and releasing scripts watcher to prevent data loss.'
    );

    isScriptsExtracted = false;
    await extensionScriptsWatcher.dispose();
    context.setExtractedScripts(false);
    context.setAllFoldersCollapsed(false);

    const projectInfo = extensionConfig.getInfo();
    await extensionUI.update({
      treeRoot: undefined,
      statusBarOptions: {
        projectFolder: projectInfo?.projectFolderName ?? '-',
      },
    });

    const selection = await vscode.window.showWarningMessage(
      strings.BUNDLE_MODIFIED_EXTERNALLY,
      strings.UI_EXTRACT_TEXT
    );
    if (selection === strings.UI_EXTRACT_TEXT) {
      await extractScripts();
    }
  } catch (error) {
    logger.logErrorUnknown(error);
  }
}

/**
 * Asynchronously refreshes the extension editor.
 *
 * To ensure that the tree is refreshed this method should be awaited.
 *
 * If a specific tree item is given, it will refresh that tree item and all of its children.
 * @param options Refresh options
 */
async function refresh(options?: RefreshOptions) {
  try {
    let item = options?.treeItem ?? extensionScripts.root;

    // Refreshes item/root based on the given argument
    extensionUI.refresh(item, !options?.treeItem);

    // Keep persisted collapsed folders and context flag in sync after structural tree changes
    await saveCollapsedFolders();
    updateAllFoldersCollapsedContext();

    // Checks if the load order file should be refreshed
    if (options?.noLoadOrderRefresh) {
      return;
    }

    // Updates load order file to match the current VSCode editor tree
    let response = await extensionScripts.updateLoadOrderFile();
    if (response === 0) {
      logger.logWarning('Load order TXT file is empty!');
      logger.logWarning(
        'You should use the RGSS Script Editor view in VSCode to load scripts'
      );
      logger.logWarning(
        'If load order TXT file is left empty, the game will not work at all!'
      );
    } else {
      logger.logInfo(
        `${response} entries were written in the load order TXT file.`
      );
    }
  } catch (error) {
    logger.logErrorUnknown(error);
  }
}

/**
 * Persists the currently collapsed folders of the active project in `workspaceState`.
 */
async function saveCollapsedFolders(): Promise<void> {
  const projectPath = extensionConfig.projectFolderPath?.fsPath;
  if (!projectPath) {
    return;
  }
  await workspaceState.setCollapsedFolders(
    projectPath,
    extensionScripts.getCollapsedFolders()
  );
}

/**
 * Restores persisted collapsed folders of the active project from `workspaceState`.
 */
function restoreCollapsedFolders(): void {
  const projectPath = extensionConfig.projectFolderPath?.fsPath;
  if (!projectPath) {
    return;
  }
  const collapsed = workspaceState.getCollapsedFolders(projectPath);
  extensionScripts.applyCollapsedFolders(collapsed);
}

/**
 * Syncs the `rgss-script-editor.allFoldersCollapsed` VS Code context key with the tree.
 */
function updateAllFoldersCollapsedContext(): void {
  context.setAllFoldersCollapsed(extensionScripts.areAllFoldersCollapsed());
}

/**
 * Expands selected tree sections (including nested descendants of selected
 * folders) in exact tree load order without duplicates.
 * @param sections Selected sections.
 * @returns Flattened sections ordered by tree position.
 */
function expandSelectedSections(
  sections: readonly EditorSectionBase[]
): EditorSectionBase[] {
  const seen = new Set<EditorSectionBase>();
  for (const section of sections) {
    seen.add(section);
    if (section.isType(EditorSectionType.Folder)) {
      for (const child of section.nestedChildren()) {
        seen.add(child);
      }
    }
  }
  return extensionScripts.root
    .nestedChildren()
    .filter((section) => seen.has(section));
}

/**
 * Interactive wizard to export the given sections either as an RPG Maker
 * bundle (`.rxdata`/`.rvdata`/`.rvdata2`, normal or obfuscated) or as a
 * standalone Ruby script (`.rb`, merged or obfuscated).
 * @param sections Sections to export in load order.
 * @param options Optional suggested filename when exporting a Ruby script.
 */
async function exportSectionsInteractive(
  sections: readonly EditorSectionBase[],
  options?: { suggestedRubyName?: string }
): Promise<void> {
  // 1. Choose output format: RPG Maker Bundle vs standalone Ruby Script (.rb)
  const formatPick = await vscode.window.showQuickPick(
    [
      {
        label: strings.EXPORT_FORMAT_BUNDLE,
        description: strings.EXPORT_FORMAT_BUNDLE_DESC,
        format: 'bundle' as const,
      },
      {
        label: strings.EXPORT_FORMAT_RUBY,
        description: strings.EXPORT_FORMAT_RUBY_DESC,
        format: 'ruby' as const,
      },
    ],
    {
      placeHolder: strings.EXPORT_FORMAT_PLACEHOLDER,
      canPickMany: false,
    }
  );
  if (!formatPick) {
    return;
  }

  // 2. Choose output/obfuscation mode
  const modeOptions: Array<{
    label: string;
    description: string;
    mode: CompileObfuscation;
  }> = [];
  if (formatPick.format === 'bundle') {
    modeOptions.push({
      label: strings.BUNDLE_CREATE_OPT_NORMAL,
      description: strings.BUNDLE_CREATE_OPT_NORMAL_DESC,
      mode: CompileObfuscation.NONE,
    });
  }
  modeOptions.push(
    {
      label: strings.BUNDLE_CREATE_OBFUSCATED_OPT_MERGE,
      description: strings.BUNDLE_CREATE_OBFUSCATED_OPT_MERGE_DESC,
      mode: CompileObfuscation.MERGE,
    },
    {
      label: strings.BUNDLE_CREATE_OBFUSCATED_OPT_ENCODED,
      description: strings.BUNDLE_CREATE_OBFUSCATED_OPT_ENCODED_DESC,
      mode: CompileObfuscation.ENCODED,
    },
    {
      label: strings.BUNDLE_CREATE_OBFUSCATED_OPT_CUSTOM,
      description: strings.BUNDLE_CREATE_OBFUSCATED_OPT_CUSTOM_DESC,
      mode: CompileObfuscation.CUSTOM,
    }
  );

  const modePick = await vscode.window.showQuickPick(modeOptions, {
    placeHolder: strings.BUNDLE_CREATE_OBFUSCATED_PLACEHOLDER,
    canPickMany: false,
  });
  if (!modePick) {
    return;
  }

  // 3. Resolve custom command (use setting if configured, otherwise prompt via InputBox)
  let customCommand: string[] | undefined = undefined;
  if (modePick.mode === CompileObfuscation.CUSTOM) {
    const configured = extensionConfig.configCompileObfuscationCommand();
    if (configured.length > 0) {
      customCommand = configured;
    } else {
      const rawCommand = await vscode.window.showInputBox({
        prompt: strings.BUNDLE_CREATE_OBFUSCATED_CUSTOM_PROMPT,
        placeHolder: strings.BUNDLE_CREATE_OBFUSCATED_CUSTOM_PLACEHOLDER,
      });
      if (!rawCommand || rawCommand.trim().length === 0) {
        return;
      }
      customCommand = parseCommandTokens(rawCommand);
    }
  }

  // 4. Confirm warning when creating a non-reconstructible obfuscated bundle
  if (
    formatPick.format === 'bundle' &&
    modePick.mode !== CompileObfuscation.NONE
  ) {
    const confirmation = await vscode.window.showWarningMessage(
      strings.BUNDLE_CREATE_OBFUSCATED_WARNING,
      { modal: true },
      strings.BUNDLE_CREATE_OBFUSCATED_CONFIRM
    );
    if (confirmation !== strings.BUNDLE_CREATE_OBFUSCATED_CONFIRM) {
      return;
    }
  }

  // 5. Choose destination path
  const projectFolder = extensionConfig.projectFolderPath;
  let defaultUri = projectFolder;
  if (formatPick.format === 'ruby' && projectFolder) {
    const preloadRel = extensionConfig.configPreloadFolder().trim();
    let baseDir = projectFolder;
    if (preloadRel) {
      const candidate = vscode.Uri.joinPath(projectFolder, preloadRel);
      if (
        fs.existsSync(candidate.fsPath) &&
        fs.statSync(candidate.fsPath).isDirectory()
      ) {
        baseDir = candidate;
      }
    }
    const baseName = options?.suggestedRubyName || 'scripts';
    defaultUri = vscode.Uri.joinPath(baseDir, `${baseName}.rb`);
  }

  const destination = await vscode.window.showSaveDialog({
    defaultUri,
    filters:
      formatPick.format === 'ruby' ? { 'Ruby Script': ['rb'] } : undefined,
  });
  if (!destination) {
    logger.logInfo('Script export cancelled by the user.');
    return;
  }

  // 6. Execute export (with progress notification for external custom commands)
  if (formatPick.format === 'ruby') {
    const rubyFilePath =
      path.extname(destination.fsPath).toLowerCase() === '.rb'
        ? destination
        : vscode.Uri.file(`${destination.fsPath}.rb`);

    const runScriptCreation = (token?: vscode.CancellationToken) =>
      extensionScripts.createObfuscatedScript(sections, rubyFilePath, {
        obfuscation: modePick.mode,
        customCommand,
        cancellationToken: token,
      });

    const response =
      modePick.mode === CompileObfuscation.CUSTOM
        ? await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: strings.BUNDLE_OBFUSCATION_PROGRESS,
              cancellable: true,
            },
            (_progress, token) => runScriptCreation(token)
          )
        : await runScriptCreation();

    if (response === ScriptsController.SCRIPT_CREATED) {
      logger.logInfo(
        `Ruby script file (${modePick.mode}) created successfully at: "${rubyFilePath.fsPath}"`
      );
      vscode.window.showInformationMessage(
        strings.SCRIPT_CREATE_OBFUSCATED_SUCCESS
      );
    } else {
      logger.logError(`Ruby script file creation reported an unknown code!`);
    }
  } else {
    const bundleFilePath = extensionConfig.processExtension(destination);

    const runBundleCreation = (token?: vscode.CancellationToken) =>
      extensionScripts.createBundle(sections, bundleFilePath, {
        obfuscation: modePick.mode,
        customCommand,
        cancellationToken: token,
      });

    const response =
      modePick.mode === CompileObfuscation.CUSTOM
        ? await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: strings.BUNDLE_OBFUSCATION_PROGRESS,
              cancellable: true,
            },
            (_progress, token) => runBundleCreation(token)
          )
        : await runBundleCreation();

    if (response === ScriptsController.BUNDLE_CREATED) {
      logger.logInfo(
        `Bundle file (${modePick.mode}) created successfully at: "${bundleFilePath.fsPath}"`
      );
      vscode.window.showInformationMessage(
        modePick.mode === CompileObfuscation.NONE
          ? strings.BUNDLE_CREATE_SUCCESS
          : strings.BUNDLE_CREATE_OBFUSCATED_SUCCESS
      );
    } else {
      logger.logError(`Bundle file creation reported an unknown code!`);
    }
  }
}

/**
 * Resolves the target tree sections for multi-item actions (delete, cut, copy,
 * toggle load, copy paths, and selected bundle creation).
 *
 * - If a context-menu item (`section`) is provided and belongs to the current tree selection,
 *   returns the full selection so multi-select batch actions work naturally.
 * - If a context-menu item (`section`) is provided and is NOT in the current selection
 *   (including when the selection is empty), returns only `[section]`.
 * - If no context-menu item is provided (e.g. keybinding or Command Palette),
 *   returns the current selection.
 * @param section Optional section passed by a VS Code context-menu invocation.
 * @returns Resolved array of target sections (may be empty).
 */
function resolveTargetSections(
  section?: EditorSectionBase
): EditorSectionBase[] {
  const selected = extensionUI.getTreeSelection() ?? [];
  if (section) {
    if (selected.length > 0 && selected.includes(section)) {
      return Array.from(selected);
    }
    return [section];
  }
  return Array.from(selected);
}

/**
 * Checks the validness of the given user input.
 *
 * If the input is invalid, it returns a string with an invalid message, otherwise ``null``.
 * @param parent Editor section parent
 * @param uri Editor section uri
 * @param name Editor section name
 * @returns Input validness
 */
function validateUserInput(
  parent: EditorSectionBase,
  uri: vscode.Uri,
  name: string
): string | null {
  let nameValidness = extensionScripts.validateName(name);
  let sectionValidness = extensionScripts.sectionFind(uri, parent);
  // Checks name validness
  if (nameValidness) {
    return vscode.l10n.t(strings.VALIDATE_INPUT_NAME, nameValidness.toString());
  }
  // Checks section validness
  if (sectionValidness) {
    return strings.VALIDATE_INPUT_PATH;
  }
  return null;
}

/**
 * Fetchs all valid folders from the current workspace.
 *
 * A valid folder is a folder in which a RGSS version was detected.
 * @returns List of valid folders.
 */
function fetchWorkspaceFolders() {
  let folders = vscode.workspace.workspaceFolders;
  if (!folders) {
    return [];
  }
  let validFolders = [];
  for (let folder of folders) {
    if (extensionConfig.checkFolder(folder.uri)) {
      validFolders.push(folder);
    }
  }
  return validFolders;
}

/**
 * Shows an error message to inform the user to check the extension's output channel
 */
function showBasicErrorMessage() {
  vscode.window.showErrorMessage(strings.ERROR_GENERIC);
}
